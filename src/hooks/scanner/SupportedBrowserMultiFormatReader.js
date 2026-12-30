// Keep ZXing imports on the same native-class distribution so exception
// identities match and the offline bundle avoids repeated ES5 helpers.
import BarcodeFormat from '@zxing/library/es2015/core/BarcodeFormat.js';
import DecodeHintType from '@zxing/library/es2015/core/DecodeHintType.js';
import NotFoundException from '@zxing/library/es2015/core/NotFoundException.js';
import ReaderException from '@zxing/library/es2015/core/ReaderException.js';
import Code128Reader from '@zxing/library/es2015/core/oned/Code128Reader.js';
import Code39Reader from '@zxing/library/es2015/core/oned/Code39Reader.js';
import ITFReader from '@zxing/library/es2015/core/oned/ITFReader.js';
import MultiFormatUPCEANReader from '@zxing/library/es2015/core/oned/MultiFormatUPCEANReader.js';
import RSS14Reader from '@zxing/library/es2015/core/oned/rss/RSS14Reader.js';
import QRCodeReader from '@zxing/library/es2015/core/qrcode/QRCodeReader.js';
import { BrowserCodeReader } from '@zxing/library/es2015/browser/BrowserCodeReader.js';

const UPC_EAN_FORMATS = new Set([
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
]);

const DEFAULT_SUPPORTED_FORMATS = Object.freeze([
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.ITF,
  BarcodeFormat.RSS_14,
  BarcodeFormat.QR_CODE,
]);

const createSupportedReaders = (hints) => {
  const requestedFormats = hints?.get?.(DecodeHintType.POSSIBLE_FORMATS);
  const formats = new Set(
    Array.isArray(requestedFormats) && requestedFormats.length > 0
      ? requestedFormats
      : DEFAULT_SUPPORTED_FORMATS,
  );
  const readers = [];
  const addOneDimensionalReaders = () => {
    if ([...UPC_EAN_FORMATS].some((format) => formats.has(format))) {
      readers.push(new MultiFormatUPCEANReader(hints));
    }
    if (formats.has(BarcodeFormat.CODE_39)) {
      readers.push(new Code39Reader(
        hints?.get?.(DecodeHintType.ASSUME_CODE_39_CHECK_DIGIT) !== undefined,
        hints?.get?.(DecodeHintType.ENABLE_CODE_39_EXTENDED_MODE) !== undefined,
      ));
    }
    if (formats.has(BarcodeFormat.CODE_128)) readers.push(new Code128Reader());
    if (formats.has(BarcodeFormat.ITF)) readers.push(new ITFReader());
    if (formats.has(BarcodeFormat.RSS_14)) readers.push(new RSS14Reader());
  };

  const tryHarder = hints?.get?.(DecodeHintType.TRY_HARDER) !== undefined;
  if (!tryHarder) addOneDimensionalReaders();
  if (formats.has(BarcodeFormat.QR_CODE)) readers.push(new QRCodeReader());
  if (tryHarder) addOneDimensionalReaders();

  return readers;
};

class SupportedMultiFormatReader {
  constructor(hints) {
    this.hints = hints;
    this.readers = createSupportedReaders(hints);
  }

  decodeWithState(image) {
    for (const reader of this.readers) {
      try {
        return reader.decode(image, this.hints);
      } catch (error) {
        const kind = error?.getKind?.();
        if (
          !(error instanceof ReaderException)
          && !['NotFoundException', 'ChecksumException', 'FormatException'].includes(kind)
        ) throw error;
      }
    }

    throw NotFoundException.getNotFoundInstance();
  }

  reset() {
    this.readers.forEach((reader) => reader.reset());
  }
}

export class SupportedBrowserMultiFormatReader extends BrowserCodeReader {
  constructor(hints, timeBetweenScansMillis = 500) {
    super(new SupportedMultiFormatReader(hints), timeBetweenScansMillis, hints);
  }

  decodeBitmap(binaryBitmap) {
    try {
      return this.reader.decodeWithState(binaryBitmap);
    } finally {
      this.reader.reset();
    }
  }
}
