// @vitest-environment node
import { describe, expect, it } from 'vitest';
import BarcodeFormat from '@zxing/library/es2015/core/BarcodeFormat.js';
import ChecksumException from '@zxing/library/es2015/core/ChecksumException.js';
import DecodeHintType from '@zxing/library/es2015/core/DecodeHintType.js';
import FormatException from '@zxing/library/es2015/core/FormatException.js';
import NotFoundException from '@zxing/library/es2015/core/NotFoundException.js';
import QRCodeWriter from '@zxing/library/es2015/core/qrcode/QRCodeWriter.js';
import LegacyNotFoundException from '@zxing/library/esm/core/NotFoundException.js';
import LegacyChecksumException from '@zxing/library/esm/core/ChecksumException.js';
import LegacyFormatException from '@zxing/library/esm/core/FormatException.js';
import { SupportedBrowserMultiFormatReader } from '../SupportedBrowserMultiFormatReader';
import {
  createBinaryBitmapFromCanvas,
  isRecoverableDecodeError,
} from '../useZxingScanner';

const EAN13_VALUE = '7501234567893';

const EAN13_L_CODES = [
  '0001101',
  '0011001',
  '0010011',
  '0111101',
  '0100011',
  '0110001',
  '0101111',
  '0111011',
  '0110111',
  '0001011',
];

const EAN13_G_CODES = [
  '0100111',
  '0110011',
  '0011011',
  '0100001',
  '0011101',
  '0111001',
  '0000101',
  '0010001',
  '0001001',
  '0010111',
];

const EAN13_R_CODES = EAN13_L_CODES.map((code) => (
  [...code].map((bit) => (bit === '0' ? '1' : '0')).join('')
));

const EAN13_PARITY = [
  'LLLLLL',
  'LLGLGG',
  'LLGGLG',
  'LLGGGL',
  'LGLLGG',
  'LGGLLG',
  'LGGGLL',
  'LGLGLG',
  'LGLGGL',
  'LGGLGL',
];

const ean13ToModules = (value) => {
  const firstDigit = Number(value[0]);
  let modules = '101';

  for (let index = 1; index <= 6; index += 1) {
    const codeSet = EAN13_PARITY[firstDigit][index - 1] === 'L'
      ? EAN13_L_CODES
      : EAN13_G_CODES;
    modules += codeSet[Number(value[index])];
  }

  modules += '01010';

  for (let index = 7; index < 13; index += 1) {
    modules += EAN13_R_CODES[Number(value[index])];
  }

  return `${modules}101`;
};

const ean8ToModules = (value) => `101${[...value.slice(0, 4)].map(d => EAN13_L_CODES[Number(d)]).join('')}01010${[...value.slice(4)].map(d => EAN13_R_CODES[Number(d)]).join('')}101`;

const code39Modules = () => [0x094, 0x109, 0x121, 0x061, 0x160, 0x094].map(pattern => (
  Array.from({ length: 9 }, (_, i) => (i % 2 ? '0' : '1').repeat(pattern & (1 << (8 - i)) ? 2 : 1)).join('')
)).join('0');

const itfModules = () => {
  const digits = [[2, 1, 1, 1, 2], [1, 2, 1, 1, 2], [2, 2, 1, 1, 1],
    [1, 1, 2, 1, 2], [2, 1, 2, 1, 1], [1, 2, 2, 1, 1]];
  return `1010${[0, 2, 4].map(i => digits[i].map((width, j) => (
    '1'.repeat(width) + '0'.repeat(digits[i + 1][j])
  )).join('')).join('')}1101`;
};

// Code 128 set B: start, "123456", checksum, stop.
const code128Modules = () => [
  [2, 1, 1, 2, 1, 4], [1, 2, 3, 2, 2, 1], [2, 2, 3, 2, 1, 1],
  [2, 2, 1, 1, 3, 2], [2, 2, 1, 2, 3, 1], [2, 1, 3, 2, 1, 2],
  [2, 2, 3, 1, 1, 2], [1, 2, 3, 1, 2, 2], [2, 3, 3, 1, 1, 1, 2]
].map(widths => widths.map((width, i) => (i % 2 ? '0' : '1').repeat(width)).join('')).join('');

const createBarcodeCanvas = ({
  value = EAN13_VALUE,
  modules = ean13ToModules(value),
  moduleScale = 3,
  quietZone = 15,
  height = 120,
} = {}) => {
  const width = modules.length * moduleScale + quietZone * 2;
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  for (let y = 0; y < height; y += 1) {
    for (let moduleIndex = 0; moduleIndex < modules.length; moduleIndex += 1) {
      if (modules[moduleIndex] !== '1') continue;

      for (let scaleIndex = 0; scaleIndex < moduleScale; scaleIndex += 1) {
        const x = quietZone + (moduleIndex * moduleScale) + scaleIndex;
        const pixelIndex = ((y * width) + x) * 4;
        data[pixelIndex] = 0;
        data[pixelIndex + 1] = 0;
        data[pixelIndex + 2] = 0;
        data[pixelIndex + 3] = 255;
      }
    }
  }

  return {
    width,
    height,
    quietZone,
    blackBarX: quietZone,
    blackBarY: Math.floor(height / 2),
    getContext: () => ({
      getImageData: () => ({ data }),
    }),
  };
};

const createBlankCanvas = ({ width = 315, height = 120 } = {}) => {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);

  return {
    width,
    height,
    getContext: () => ({
      getImageData: () => ({ data }),
    }),
  };
};

const createReader = () => new SupportedBrowserMultiFormatReader(new Map([
  [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13]],
]));

describe('useZxingScanner real pixel decode path', () => {
  it.each([
    [BarcodeFormat.EAN_13, 'MultiFormatUPCEANReader'],
    [BarcodeFormat.EAN_8, 'MultiFormatUPCEANReader'],
    [BarcodeFormat.UPC_A, 'MultiFormatUPCEANReader'],
    [BarcodeFormat.UPC_E, 'MultiFormatUPCEANReader'],
    [BarcodeFormat.CODE_128, 'Code128Reader'],
    [BarcodeFormat.CODE_39, 'Code39Reader'],
    [BarcodeFormat.ITF, 'ITFReader'],
    [BarcodeFormat.RSS_14, 'RSS14Reader'],
    [BarcodeFormat.QR_CODE, 'QRCodeReader'],
  ])('constructs the existing reader for supported format %s', (format, expectedReader) => {
    const reader = new SupportedBrowserMultiFormatReader(new Map([
      [DecodeHintType.POSSIBLE_FORMATS, [format]],
    ]));
    expect(reader.reader.readers.map(item => item.constructor.name)).toEqual([expectedReader]);
  });
  it.each([
    ['EAN-8', BarcodeFormat.EAN_8, ean8ToModules('55123457'), '55123457'],
    ['UPC-A', BarcodeFormat.UPC_A, ean13ToModules('0036000291452'), '036000291452'],
    ['Code 39', BarcodeFormat.CODE_39, code39Modules(), 'A123'],
    ['Code 128', BarcodeFormat.CODE_128, code128Modules(), '123456'],
    ['ITF', BarcodeFormat.ITF, itfModules(), '123456'],
  ])('decodes real %s pixels with the supported reader', (_label, format, modules, expected) => {
    const reader = new SupportedBrowserMultiFormatReader(new Map([
      [DecodeHintType.POSSIBLE_FORMATS, [format]],
    ]));
    expect(reader.decodeBitmap(createBinaryBitmapFromCanvas(createBarcodeCanvas({ modules, quietZone: 45 }))).getText()).toBe(expected);
  });

  it('decodes QR pixels with the same reader used for permitted QR scans', () => {
    const value = 'https://example.invalid/lanzo-qa';
    const matrix = new QRCodeWriter().encode(value, BarcodeFormat.QR_CODE, 180, 180, null);
    const width = matrix.getWidth();
    const height = matrix.getHeight();
    const data = new Uint8ClampedArray(width * height * 4).fill(255);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        if (!matrix.get(x, y)) continue;
        const index = (y * width + x) * 4;
        data[index] = data[index + 1] = data[index + 2] = 0;
      }
    }
    const canvas = { width, height, getContext: () => ({ getImageData: () => ({ data }) }) };
    const reader = new SupportedBrowserMultiFormatReader(new Map([
      [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.QR_CODE]],
    ]));
    expect(reader.decodeBitmap(createBinaryBitmapFromCanvas(canvas)).getText()).toBe(value);
  });
  it('decodes the deterministic EAN-13 fixture through the production bitmap path', () => {
    const canvas = createBarcodeCanvas();
    const reader = createReader();
    const result = reader.decodeBitmap(createBinaryBitmapFromCanvas(canvas));

    expect(result.getText()).toBe(EAN13_VALUE);
  });

  it('keeps consecutive ROI and full normal bitmap polarity deterministic', () => {
    const roiCanvas = createBarcodeCanvas({ moduleScale: 3, quietZone: 15 });
    const fullCanvas = createBarcodeCanvas({ moduleScale: 2, quietZone: 24, height: 160 });
    const reader = createReader();
    const roiBitmap = createBinaryBitmapFromCanvas(roiCanvas);
    const fullBitmap = createBinaryBitmapFromCanvas(fullCanvas);

    expect(roiBitmap.getBlackMatrix().get(roiCanvas.blackBarX, roiCanvas.blackBarY)).toBe(true);
    expect(fullBitmap.getBlackMatrix().get(fullCanvas.blackBarX, fullCanvas.blackBarY)).toBe(true);
    expect(reader.decodeBitmap(roiBitmap).getText()).toBe(EAN13_VALUE);
    expect(reader.decodeBitmap(fullBitmap).getText()).toBe(EAN13_VALUE);
  });

  it('decodes a real EAN-13 with normal and TRY_HARDER readers sharing one bitmap', () => {
    const canvas = createBarcodeCanvas();
    const bitmap = createBinaryBitmapFromCanvas(canvas);
    const normalReader = createReader();
    const hardReader = new SupportedBrowserMultiFormatReader(new Map([
      [DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13]],
      [DecodeHintType.TRY_HARDER, true],
    ]));

    expect(normalReader.decodeBitmap(bitmap).getText()).toBe(EAN13_VALUE);
    expect(hardReader.decodeBitmap(bitmap).getText()).toBe(EAN13_VALUE);
  });

  it('captures and classifies a real blank-frame NotFound as recoverable', () => {
    const reader = createReader();
    let thrownError;

    try {
      reader.decodeBitmap(createBinaryBitmapFromCanvas(createBlankCanvas()));
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toBeInstanceOf(NotFoundException);
    expect(thrownError.getKind()).toBe(NotFoundException.kind);
    expect(isRecoverableDecodeError(thrownError)).toBe(true);
  });

  it.each([
    ['NotFoundException', NotFoundException, () => NotFoundException.getNotFoundInstance()],
    ['ChecksumException', ChecksumException, () => ChecksumException.getChecksumInstance()],
    ['FormatException', FormatException, () => FormatException.getFormatInstance()],
  ])('classifies a real %s without consulting constructor.name', (_label, ErrorType, createError) => {
    const error = createError();

    expect(error).toBeInstanceOf(ErrorType);
    expect(isRecoverableDecodeError(error)).toBe(true);
    expect(isRecoverableDecodeError({ name: error.name })).toBe(false);
  });

  it('does not classify an ordinary Error as recoverable', () => {
    expect(isRecoverableDecodeError(new Error('decoder broke'))).toBe(false);
  });

  it.each([
    () => LegacyNotFoundException.getNotFoundInstance(),
    () => LegacyChecksumException.getChecksumInstance(),
    () => LegacyFormatException.getFormatInstance(),
  ])('recognizes the same recoverable exception from the previous distribution', (createError) => {
    expect(isRecoverableDecodeError(createError())).toBe(true);
  });
});
