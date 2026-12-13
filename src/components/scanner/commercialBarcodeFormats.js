import './ScannerDesktopNotice.css';
import BarcodeFormat from '@zxing/library/es2015/core/BarcodeFormat.js';
import DecodeHintType from '@zxing/library/es2015/core/DecodeHintType.js';

export const COMMERCIAL_BARCODE_FORMATS = Object.freeze([
  BarcodeFormat.EAN_13,
  BarcodeFormat.EAN_8,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.ITF,
  BarcodeFormat.RSS_14,
]);

export const COMMERCIAL_BARCODE_SCAN_HINTS = new Map([
  [DecodeHintType.POSSIBLE_FORMATS, COMMERCIAL_BARCODE_FORMATS],
]);
