import * as XLSX from 'xlsx';
import { normalizeSupplierPromotion, parseSupplierMoney, SUPPLIER_IMPORT_LIMITS, validateCalendarDateKey } from '../services/suppliers/supplierImportRules';

const FAILURE = Object.freeze({
  FILE_TOO_LARGE: 'SUPPLIER_FILE_TOO_LARGE',
  FORMAT_UNSUPPORTED: 'SUPPLIER_FORMAT_UNSUPPORTED',
  FILE_CORRUPT: 'SUPPLIER_FILE_CORRUPT',
  LIMIT_EXCEEDED: 'SUPPLIER_FILE_LIMIT_EXCEEDED',
  CSV_ENCODING: 'SUPPLIER_CSV_ENCODING_INVALID',
  CSV_QUOTE: 'SUPPLIER_CSV_QUOTE_INVALID',
  WORKER_CONTEXT: 'SUPPLIER_WORKER_CONTEXT_STALE',
  MAPPING: 'SUPPLIER_MAPPING_INVALID'
});

let activeJob = null;

const fail = (code) => Object.assign(new Error(code), { code });
const cleanText = (value, maxLength = SUPPLIER_IMPORT_LIMITS.maxFieldLength) => {
  if (value === null || value === undefined) return '';
  const text = String(value).normalize('NFKC');
  if (text.length > maxLength) throw fail(FAILURE.LIMIT_EXCEEDED);
  return text;
};

const stableJson = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
};

const sha256 = async (buffer) => {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

const inspectZip = (bytes) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minimum = Math.max(0, bytes.length - 65_557);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0 || eocd + 22 > bytes.length) throw fail(FAILURE.FILE_CORRUPT);
  const entries = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (!entries || entries > SUPPLIER_IMPORT_LIMITS.maxZipEntries
    || directorySize > 1024 * 1024 || directoryOffset + directorySize > eocd) {
    throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  let cursor = directoryOffset;
  let expandedBytes = 0;
  const names = new Set();
  for (let entry = 0; entry < entries; entry += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw fail(FAILURE.FILE_CORRUPT);
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expanded = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > bytes.length || (flags & 1) || ![0, 8].includes(method)) {
      throw fail(FAILURE.FILE_CORRUPT);
    }
    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    if (name.startsWith('/') || name.includes('..') || name.includes('\\')) throw fail(FAILURE.FILE_CORRUPT);
    names.add(name);
    expandedBytes += expanded;
    if (expandedBytes > SUPPLIER_IMPORT_LIMITS.maxExpandedBytes) throw fail(FAILURE.LIMIT_EXCEEDED);
    cursor = entryEnd;
  }
  if (cursor > directoryOffset + directorySize) throw fail(FAILURE.FILE_CORRUPT);
  return names;
};

const countSeparators = (line, separator) => {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') {
      if (quoted && line[i + 1] === '"') { i += 1; continue; }
      quoted = !quoted;
    } else if (!quoted && line[i] === separator) count += 1;
  }
  return count;
};

const detectDelimiter = (text) => {
  const sample = text.split(/\r?\n/).filter((line) => line.trim()).slice(0, 12);
  const comma = sample.map((line) => countSeparators(line, ',')).filter(Boolean);
  const semi = sample.map((line) => countSeparators(line, ';')).filter(Boolean);
  const average = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  const commaAverage = average(comma);
  const semiAverage = average(semi);
  if (semiAverage > commaAverage) return ';';
  if (commaAverage > 0) return ',';
  throw fail(FAILURE.FORMAT_UNSUPPORTED);
};

const parseCsv = (text) => {
  const normalized = text.replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(normalized);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const finishField = () => {
    if (field.length > SUPPLIER_IMPORT_LIMITS.maxFieldLength) throw fail(FAILURE.LIMIT_EXCEEDED);
    row.push(field);
    field = '';
    if (row.length > SUPPLIER_IMPORT_LIMITS.maxColumns) throw fail(FAILURE.LIMIT_EXCEEDED);
  };
  const finishRow = () => {
    finishField();
    rows.push(row);
    row = [];
    if (rows.length > SUPPLIER_IMPORT_LIMITS.maxRows + 1) throw fail(FAILURE.LIMIT_EXCEEDED);
  };
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (quoted) {
      if (char === '"' && normalized[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field.length === 0) quoted = true;
    else if (char === delimiter) finishField();
    else if (char === '\n') finishRow();
    else if (char === '\r') {
      if (normalized[index + 1] !== '\n') finishRow();
    } else field += char;
    if (field.length > SUPPLIER_IMPORT_LIMITS.maxFieldLength) throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  if (quoted) throw fail(FAILURE.CSV_QUOTE);
  if (field.length || row.length || !rows.length) finishRow();
  const width = Math.max(...rows.map((values) => values.length));
  if (rows.length > SUPPLIER_IMPORT_LIMITS.maxRows + 1 || width > SUPPLIER_IMPORT_LIMITS.maxColumns
    || rows.length * width > SUPPLIER_IMPORT_LIMITS.maxCells) throw fail(FAILURE.LIMIT_EXCEEDED);
  return { rows, delimiter, columnCount: width };
};

const fieldText = (cell) => {
  if (!cell) return '';
  if (cell.f && (cell.v === undefined || cell.v === null || cell.v === '')) return '';
  return cleanText(cell.w !== undefined && cell.w !== null ? cell.w : cell.v);
};

const getSheetRange = (worksheet) => {
  if (!worksheet?.['!ref']) return { range: null, rows: 0, columns: 0 };
  const range = XLSX.utils.decode_range(worksheet['!ref']);
  // Keep Excel's absolute row and column coordinates so a used range starting
  // at B2 still maps to the visible A/B/C/... positions shown in the preview.
  const rows = range.e.r + 1;
  const columns = range.e.c + 1;
  if (rows < 1 || columns < 1 || rows > SUPPLIER_IMPORT_LIMITS.maxRows + 1
    || columns > SUPPLIER_IMPORT_LIMITS.maxColumns || rows * columns > SUPPLIER_IMPORT_LIMITS.maxCells) {
    throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  return { range, rows, columns };
};

const worksheetCell = (job, rowIndex, columnIndex) => {
  if (job.format === 'csv') {
    const value = job.rows[rowIndex]?.[columnIndex] ?? '';
    return { raw: value, display: value, formula: false, formulaResultPresent: false, numeric: false };
  }
  const address = XLSX.utils.encode_cell({ r: rowIndex, c: columnIndex });
  const cell = job.worksheet?.[address];
  if (!cell) return { raw: '', display: '', formula: false, formulaResultPresent: false, numeric: false };
  return {
    raw: cell.v,
    display: fieldText(cell),
    formula: Boolean(cell.f),
    formulaResultPresent: Boolean(cell.f && cell.v !== undefined && cell.v !== null && cell.v !== ''),
    numeric: cell.t === 'n'
  };
};

const sheetNames = (workbook) => workbook.SheetNames.map((name) => cleanText(name, 128));
const getRowCount = (job) => job.format === 'csv' ? job.rows.length : getSheetRange(job.worksheet).rows;
const getColumnCount = (job) => job.columnCount ?? (job.format === 'csv'
  ? Math.max(...job.rows.map((row) => row.length))
  : getSheetRange(job.worksheet).columns);

const readGridRow = (job, rowIndex, columns) => Array.from({ length: columns }, (_, columnIndex) => ({
  value: worksheetCell(job, rowIndex, columnIndex).display
}));

const HEADER_WORDS = Object.freeze({
  barcode: ['codigo de barras', 'codigo barras', 'ean', 'upc', 'gtin', 'codigo'],
  description: ['descripcion', 'producto', 'articulo', 'nombre'],
  listPrice: ['precio lista', 'lista', 'precio regular', 'regular'],
  finalPrice: ['precio final', 'precio proveedor', 'precio neto', 'precio'],
  presentation: ['presentacion', 'unidad', 'contenido', 'empaque'],
  promotion: ['promocion', 'oferta', 'descuento']
});

const headerScore = (job, rowIndex, columns) => {
  const values = Array.from({ length: columns }, (_, column) => worksheetCell(job, rowIndex, column).display)
    .map((value) => String(value).toLocaleLowerCase('es-MX').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim());
  let score = 0;
  for (const words of Object.values(HEADER_WORDS)) if (values.some((value) => words.some((word) => value.includes(word)))) score += 1;
  return score;
};

const analyzeSelectedSheet = (job) => {
  const columns = getColumnCount(job);
  const rowCount = getRowCount(job);
  const searchEnd = Math.min(rowCount, 40);
  let guessedHeaderRow = 0;
  let bestScore = -1;
  for (let row = 0; row < searchEnd; row += 1) {
    const score = headerScore(job, row, columns);
    if (score > bestScore) { bestScore = score; guessedHeaderRow = row; }
  }
  const previewCount = Math.min(rowCount, SUPPLIER_IMPORT_LIMITS.previewRows);
  const candidateCount = Math.min(rowCount, 40);
  return {
    rowCount,
    columnCount: columns,
    guessedHeaderRow: guessedHeaderRow + 1,
    headerCandidates: Array.from({ length: candidateCount }, (_, index) => ({
      rowNumber: index + 1,
      values: readGridRow(job, index, columns).map((cell) => cell.value)
    })),
    preview: Array.from({ length: previewCount }, (_, index) => ({
      rowNumber: index + 1,
      cells: readGridRow(job, index, columns)
    }))
  };
};

const createActiveJob = (job, fileHash) => ({ ...job, fileHash, nextOffset: 0,
  summary: { valid: 0, incomplete: 0, invalid: 0, ignored: 0, duplicateRows: 0, conflictCodes: 0 },
  barcodeGroups: new Map() });

const previewRows = (job, offset, count, sheetName = job.sheetName) => {
  if (job.format === 'xlsx') chooseSheet(job, sheetName);
  const rowCount = getRowCount(job);
  const columns = getColumnCount(job);
  const start = Number(offset);
  const size = Number(count);
  if (!Number.isInteger(start) || start < 0 || !Number.isInteger(size) || size < 1 || size > 50) {
    throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  const end = Math.min(rowCount, start + size);
  return { rowCount, offset: start, rows: Array.from({ length: Math.max(0, end - start) }, (_, index) => ({
    rowNumber: start + index + 1,
    cells: readGridRow(job, start + index, columns)
  })) };
};

const readSpreadsheet = async (buffer) => {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw fail(FAILURE.FORMAT_UNSUPPORTED);
  const entries = inspectZip(bytes);
  if (!entries.has('[Content_Types].xml') || !entries.has('xl/workbook.xml')) throw fail(FAILURE.FORMAT_UNSUPPORTED);
  if (entries.has('xl/vbaProject.bin')) throw fail(FAILURE.FORMAT_UNSUPPORTED);
  let workbook;
  try {
    workbook = XLSX.read(buffer, {
      type: 'array', cellDates: false, cellFormula: true, cellHTML: false,
      bookVBA: false, bookFiles: false, WTF: true
    });
  } catch { throw fail(FAILURE.FILE_CORRUPT); }
  if (!Array.isArray(workbook.SheetNames) || workbook.SheetNames.length < 1 || workbook.SheetNames.length > 20) {
    throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  let totalCells = 0;
  for (const sheetName of workbook.SheetNames) {
    const dimensions = getSheetRange(workbook.Sheets[sheetName]);
    totalCells += dimensions.rows * dimensions.columns;
    if (totalCells > SUPPLIER_IMPORT_LIMITS.maxCells) throw fail(FAILURE.LIMIT_EXCEEDED);
  }
  return workbook;
};

const sanitizeFileName = (fileName) => Array.from(String(fileName || 'lista'), (character) => {
  const code = character.codePointAt(0);
  return character === '/' || character === '\\' || code < 32 || code === 127 ? '_' : character;
}).join('').trim().slice(0, 120) || 'lista';

const analyzeFile = async (message, postProgress) => {
  const buffer = message.arrayBuffer;
  const fileName = sanitizeFileName(message.fileName);
  const extension = String(fileName.split('.').pop() || '').toLowerCase();
  if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength) throw fail(FAILURE.FILE_CORRUPT);
  if (buffer.byteLength > SUPPLIER_IMPORT_LIMITS.maxFileBytes) throw fail(FAILURE.FILE_TOO_LARGE);
  if (!['xlsx', 'csv'].includes(extension)) throw fail(FAILURE.FORMAT_UNSUPPORTED);
  postProgress({ phase: 'analyzing', progress: 10 });
  const bytes = new Uint8Array(buffer);
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) {
    throw fail(FAILURE.FORMAT_UNSUPPORTED);
  }
  if (extension === 'xlsx') {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw fail(FAILURE.FORMAT_UNSUPPORTED);
    const workbook = await readSpreadsheet(buffer);
    const selected = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[selected];
    const range = getSheetRange(worksheet);
    const job = { id: message.jobId, format: 'xlsx', workbook, worksheet, sheetName: selected,
      fileName, columnCount: range.columns };
    const selectedAnalysis = analyzeSelectedSheet(job);
    const fileHash = await sha256(buffer);
    activeJob = createActiveJob(job, fileHash);
    postProgress({ phase: 'validation', progress: 100 });
    return { format: 'xlsx', fileName, fileBytes: buffer.byteLength, fileHash, sheets: sheetNames(workbook), ...selectedAnalysis };
  }
  if ((bytes[0] === 0x50 && bytes[1] === 0x4b)
    || (bytes[0] === 0xd0 && bytes[1] === 0xcf)
    || (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46)) {
    throw fail(FAILURE.FORMAT_UNSUPPORTED);
  }

  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { throw fail(FAILURE.CSV_ENCODING); }
  if (text.includes('\u0000') || /^\s*%PDF-/.test(text)) throw fail(FAILURE.FORMAT_UNSUPPORTED);
  postProgress({ phase: 'validation', progress: 35 });
  const parsed = parseCsv(text);
  const fileHash = await sha256(buffer);
  const job = { id: message.jobId, format: 'csv', fileName, rows: parsed.rows,
    delimiter: parsed.delimiter, columnCount: parsed.columnCount };
  const analysis = analyzeSelectedSheet(job);
  activeJob = createActiveJob(job, fileHash);
  postProgress({ phase: 'validation', progress: 100 });
  return { format: 'csv', fileName, fileBytes: buffer.byteLength, fileHash,
    sheets: ['CSV'], delimiter: parsed.delimiter, ...analysis };
};

const chooseSheet = (job, requested) => {
  if (job.format !== 'xlsx') return;
  if (!job.workbook.SheetNames.includes(requested)) throw fail(FAILURE.WORKER_CONTEXT);
  job.sheetName = requested;
  job.worksheet = job.workbook.Sheets[requested];
  job.columnCount = getSheetRange(job.worksheet).columns;
};

const normalizeDate = (value) => {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && validateCalendarDateKey(text)) return text;
  const dayFirst = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text);
  if (!dayFirst) return null;
  const normalized = `${dayFirst[3]}-${dayFirst[2].padStart(2, '0')}-${dayFirst[1].padStart(2, '0')}`;
  return validateCalendarDateKey(normalized) ? normalized : null;
};

const promotionTextDisagreesWithList = (value, listValidFrom, listValidTo) => {
  if ((!listValidFrom && !listValidTo) || !value) return false;
  const listStart = listValidFrom || '0000-01-01';
  const listEnd = listValidTo || '9999-12-31';
  const normalized = String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-MX');
  const explicitDates = [...normalized.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/g)]
    .map((match) => `${match[3]}-${match[2].padStart(2, '0')}-${match[1].padStart(2, '0')}`)
    .filter(validateCalendarDateKey);
  if (explicitDates.some((date) => date < listStart || date > listEnd)) return true;
  const monthAliases = [
    ['01', 'enero', 'ene'], ['02', 'febrero', 'feb'], ['03', 'marzo', 'mar'],
    ['04', 'abril', 'abr'], ['05', 'mayo'], ['06', 'junio', 'jun'],
    ['07', 'julio', 'jul'], ['08', 'agosto', 'ago'], ['09', 'septiembre', 'setiembre', 'sep', 'set'],
    ['10', 'octubre', 'oct'], ['11', 'noviembre', 'nov'], ['12', 'diciembre', 'dic']
  ];
  for (const [month, ...aliases] of monthAliases) {
    const alternates = aliases.sort((left, right) => right.length - left.length).join('|');
    const pattern = new RegExp(`\\b(?:${alternates})\\.?\\s*(?:de\\s*)?(20\\d{2})\\b|\\b(20\\d{2})\\s+(?:${alternates})\\b`, 'g');
    for (const match of normalized.matchAll(pattern)) {
      const year = match[1] || match[2];
      const monthStart = `${year}-${month}-01`;
      const finalDay = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
      const monthEnd = `${year}-${month}-${String(finalDay).padStart(2, '0')}`;
      if (monthEnd < listStart || monthStart > listEnd) return true;
    }
  }
  return false;
};

const parseMoneyCell = (cell) => {
  if (!cell) return parseSupplierMoney(null);
  if (cell.state === 'unknown') return { state: 'unknown', amount: null, raw: null,
    reason: cell.issue || 'source_value_unavailable' };
  return parseSupplierMoney(cell.value);
};

const mappedCell = (job, rowIndex, columnIndex) => {
  if (!Number.isInteger(columnIndex) || columnIndex < 0 || columnIndex >= getColumnCount(job)) return null;
  const cell = worksheetCell(job, rowIndex, columnIndex);
  if (cell.formula && !cell.formulaResultPresent) {
    return { value: null, raw: null, state: 'unknown', issue: 'formula_result_unavailable', source: 'formula' };
  }
  const value = cleanText(cell.display);
  return {
    value,
    raw: value,
    state: cell.formula ? 'review' : (value.trim() ? 'present' : 'absent'),
    issue: cell.formula ? 'stored_formula_result_requires_review' : null,
    source: cell.formula ? 'stored_formula_result' : cell.numeric ? 'numeric_cell_display' : 'text'
  };
};

const normalizeBarcode = (cell) => {
  if (!cell || cell.state === 'absent') return { state: 'absent', value: null, issue: null };
  if (cell.state === 'unknown') return { state: 'unknown', value: null, issue: cell.issue };
  const value = String(cell.value || '').trim();
  if (!value) return { state: 'absent', value: null, issue: null };
  if (cell.numeric || cell.source === 'numeric_cell_display') {
    return { state: 'unknown', value, issue: 'numeric_excel_barcode_may_have_lost_leading_zeroes' };
  }
  if (!/^\d+$/.test(value)) return { state: 'invalid', value, issue: 'barcode_not_plain_digits' };
  if (cell.state === 'review') return { state: 'unknown', value, issue: cell.issue };
  return { state: 'valid', value, issue: null };
};

const normalizeOfferRow = (job, rowIndex, mapping, options) => {
  const read = (field) => mapping[field] === null || mapping[field] === undefined
    ? null : mappedCell(job, rowIndex, mapping[field]);
  const barcodeCell = read('barcode');
  const descriptionCell = read('description');
  const presentationCell = read('presentation');
  const listPriceCell = read('listPrice');
  const finalPriceCell = read('finalPrice');
  const currencyCell = read('currency');
  const promotionCell = read('promotion');
  const promotionPeriodCell = read('promotionPeriod');
  const promoFromCell = read('promotionValidFrom');
  const promoToCell = read('promotionValidTo');
  const cells = [barcodeCell, descriptionCell, presentationCell, listPriceCell, finalPriceCell,
    currencyCell, promotionCell, promotionPeriodCell, promoFromCell, promoToCell];
  const hasFormulaEvidence = cells.some((cell) => cell?.state === 'unknown' || cell?.state === 'review');
  if (cells.every((cell) => !cell || !String(cell.value || '').trim()) && !hasFormulaEvidence) {
    return { rowNumber: rowIndex + 1, quality: 'ignored', issues: ['empty_or_non_offer_row'] };
  }

  const barcode = normalizeBarcode(barcodeCell);
  const description = String(descriptionCell?.value || '').trim();
  const hasPriceText = Boolean(String(listPriceCell?.value || '').trim() || String(finalPriceCell?.value || '').trim());
  if (barcode.state !== 'valid' && !description && !hasPriceText && !hasFormulaEvidence) {
    return { rowNumber: rowIndex + 1, quality: 'ignored', issues: ['unclassified_title_or_note_row'] };
  }
  if (barcode.state === 'absent' && /^(?:sub\s*total|total|nota|vigencia)\b/i.test(description)) {
    return { rowNumber: rowIndex + 1, quality: 'ignored', issues: ['unclassified_total_or_note_row'] };
  }
  const presentation = String(presentationCell?.value || '').trim();
  const listPrice = parseMoneyCell(listPriceCell);
  const finalPrice = parseMoneyCell(finalPriceCell);
  const rowCurrency = String(currencyCell?.value || '').trim().toUpperCase();
  const selectedCurrency = String(options.currency || 'MXN').trim().toUpperCase();
  const priceCurrencyContradiction = [listPrice, finalPrice].some((money) => money.currencyEvidence
    && (money.currencyEvidence.contradictory || (money.currencyEvidence.code && money.currencyEvidence.code !== selectedCurrency)));
  const currencyContradiction = Boolean((rowCurrency && selectedCurrency && rowCurrency !== selectedCurrency)
    || priceCurrencyContradiction);
  const issues = [];
  if (barcode.issue) issues.push(barcode.issue);
  if (barcode.state === 'absent') issues.push('barcode_missing');
  if (!description) issues.push('description_missing');
  if (listPrice.state === 'absent') issues.push('list_price_missing');
  if (listPrice.state === 'invalid') issues.push('list_price_invalid');
  if (finalPrice.state === 'invalid') issues.push('final_price_invalid');
  if (finalPrice.state === 'absent') issues.push('final_price_missing');
  if (listPrice.state === 'unknown' || finalPrice.state === 'unknown') {
    issues.push([listPrice, finalPrice].some((money) => money.reason === 'ambiguous_thousands_or_decimal_separator')
      ? 'price_separator_ambiguous' : 'price_value_unknown');
  }
  const hasStoredFormulaReview = cells.some((cell) => cell?.state === 'review');
  const hasUnavailableFormulaValue = cells.some((cell) => cell?.state === 'unknown');
  if (hasStoredFormulaReview) issues.push('stored_formula_result_requires_review');
  if (hasUnavailableFormulaValue) issues.push('formula_result_unavailable');
  if (currencyContradiction) issues.push('currency_contradiction');
  if (currencyCell?.state === 'review') issues.push('currency_formula_requires_review');

  const invalid = barcode.state === 'invalid' || listPrice.state === 'invalid' || finalPrice.state === 'invalid'
    || (rowCurrency && selectedCurrency && rowCurrency !== selectedCurrency);
  const incomplete = barcode.state !== 'valid' || !description || finalPrice.state === 'absent'
    || finalPrice.state === 'unknown' || listPrice.state === 'unknown' || listPrice.state === 'absent'
    || hasStoredFormulaReview || hasUnavailableFormulaValue || issues.includes('currency_contradiction');
  const promotionInfo = normalizeSupplierPromotion(promotionCell?.value);
  const promotion = promotionInfo.value;
  const promotionPeriodInfo = normalizeSupplierPromotion(promotionPeriodCell?.value);
  const promotionPeriod = promotionPeriodInfo.notApplicable ? '' : String(promotionPeriodCell?.value || '').trim();
  const promotionValidFrom = normalizeDate(promoFromCell?.value);
  const promotionValidTo = normalizeDate(promoToCell?.value);
  if ((promoFromCell?.value && !promotionValidFrom) || (promoToCell?.value && !promotionValidTo)) {
    issues.push('promotion_validity_unknown');
  }
  const listValidFrom = normalizeDate(options.listValidFrom);
  const listValidTo = normalizeDate(options.listValidTo);
  if ((promotionValidFrom && listValidFrom && promotionValidFrom < listValidFrom)
    || (promotionValidTo && listValidTo && promotionValidTo > listValidTo)) {
    issues.push('promotion_list_date_discrepancy');
  }
  if (promotionTextDisagreesWithList(promotion, listValidFrom, listValidTo)) {
    issues.push('promotion_list_date_discrepancy');
  }
  if (promotionTextDisagreesWithList(promotionPeriod, listValidFrom, listValidTo)) {
    issues.push('promotion_list_date_discrepancy');
  }
  if (promotionInfo.notApplicable && (promotionValidFrom || promotionValidTo
    || (promotionPeriod && !promotionPeriodInfo.notApplicable))) {
    issues.push('promotion_marker_date_contradiction');
  }
  const quality = invalid || currencyContradiction ? 'invalid' : incomplete
    || issues.includes('promotion_list_date_discrepancy') || issues.includes('promotion_marker_date_contradiction') ? 'incomplete' : 'valid';
  const promotionValidityState = promotionInfo.notApplicable && !promotionValidFrom && !promotionValidTo
    && (!promotionPeriod || promotionPeriodInfo.notApplicable) ? 'not_applicable'
    : promotion && promotionValidFrom && promotionValidTo ? 'confirmed' : 'unknown';
  const evidenceForPrice = (cell, money) => cell && (cell.issue || ['unknown', 'review'].includes(cell.state)
    || money?.currencyEvidence || money?.state === 'unknown' || money?.state === 'invalid')
    ? { source: cell.source, issue: currencyContradiction && money?.currencyEvidence ? 'currency_contradiction' : cell.issue || money?.reason || null,
      raw: cell.raw } : null;
  return {
    rowNumber: rowIndex + 1,
    barcode: barcode.value,
    barcodeState: barcode.state,
    description,
    normalizedName: description.toLocaleLowerCase('es-MX').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim(),
    presentation,
    listPrice,
    finalPrice,
    currency: selectedCurrency || rowCurrency || 'MXN',
    promotion,
    promotionPeriod,
    promotionValidFrom,
    promotionValidTo,
    promotionValidityState,
    fieldStates: {
      barcode: barcode.state,
      description: descriptionCell?.state || 'absent',
      presentation: presentationCell?.state || 'absent',
      listPrice: listPrice.state,
      finalPrice: finalPrice.state,
      currency: rowCurrency && selectedCurrency && rowCurrency !== selectedCurrency
        ? 'contradictory' : currencyCell?.state || 'absent',
      promotion: promotionCell?.state || 'absent',
      promotionPeriod: promotionPeriodCell?.state || 'absent',
      promotionValidFrom: promoFromCell?.state || 'absent',
      promotionValidTo: promoToCell?.state || 'absent'
    },
    fieldEvidence: Object.fromEntries([
      ['barcode', barcodeCell], ['description', descriptionCell], ['listPrice', listPriceCell],
      ['finalPrice', finalPriceCell], ['currency', currencyCell], ['presentation', presentationCell],
      ['promotion', promotionCell], ['promotionPeriod', promotionPeriodCell],
      ['promotionValidFrom', promoFromCell], ['promotionValidTo', promoToCell]
    ].filter(([field, cell]) => cell && (cell.issue || cell.state === 'unknown' || cell.state === 'review'
      || (field === 'currency' && currencyContradiction)
      || (field === 'listPrice' && evidenceForPrice(listPriceCell, listPrice))
      || (field === 'finalPrice' && evidenceForPrice(finalPriceCell, finalPrice))
      || (field === 'promotion' && (promotionInfo.notApplicable || promotionValidityState === 'unknown'))
      || (field === 'promotionPeriod' && (promotionPeriod || promotionPeriodInfo.notApplicable))))
      .map(([field, cell]) => [field, field === 'listPrice' ? evidenceForPrice(cell, listPrice)
        : field === 'finalPrice' ? evidenceForPrice(cell, finalPrice)
          : { source: cell.source, issue: field === 'promotion' && promotionInfo.notApplicable
            ? 'explicit_no_promotion_marker' : field === 'promotionPeriod' && promotionPeriodInfo.notApplicable
              ? 'explicit_no_promotion_period_marker' : field === 'promotionPeriod' ? 'ambiguous_promotion_period' : cell.issue || null,
          raw: cell.raw }])) ,
    issues: [...new Set(issues)],
    quality,
    sourceRow: rowIndex + 1
  };
};

const validateMapping = (mapping, columns) => {
  if (!mapping || !Number.isInteger(mapping.barcode) || !Number.isInteger(mapping.description)
    || mapping.barcode < 0 || mapping.description < 0 || mapping.barcode >= columns || mapping.description >= columns) {
    throw fail(FAILURE.MAPPING);
  }
  for (const value of Object.values(mapping)) {
    if (value !== null && value !== undefined && (!Number.isInteger(value) || value < 0 || value >= columns)) {
      throw fail(FAILURE.MAPPING);
    }
  }
  if (Number.isInteger(mapping.listPrice) && mapping.listPrice === mapping.finalPrice) throw fail(FAILURE.MAPPING);
};

const processBatch = (message, postProgress) => {
  const job = activeJob;
  if (!job || message.jobId !== job.id) throw fail(FAILURE.WORKER_CONTEXT);
  const count = Number(message.count);
  const offset = Number(message.offset);
  if (!Number.isInteger(count) || count < 100 || count > 250 || !Number.isInteger(offset)
    || offset !== job.nextOffset || !message.mapping || !message.options) throw fail(FAILURE.MAPPING);
  if (job.format === 'xlsx') chooseSheet(job, message.sheetName);
  const columns = getColumnCount(job);
  validateMapping(message.mapping, columns);
  const headerRowIndex = Number(message.headerRow) - 1;
  if (!Number.isInteger(headerRowIndex) || headerRowIndex < 0 || headerRowIndex >= getRowCount(job)) throw fail(FAILURE.MAPPING);
  const start = Math.max(offset, headerRowIndex + 1);
  const end = Math.min(getRowCount(job), start + count);
  const rows = [];
  for (let rowIndex = start; rowIndex < end; rowIndex += 1) rows.push(normalizeOfferRow(job, rowIndex, message.mapping, message.options));
  const newConflictBarcodes = [];
  for (const row of rows) {
    job.summary[row.quality] += 1;
    if (!row.barcode || row.barcodeState !== 'valid') continue;
    const signature = JSON.stringify([row.presentation || '', row.currency || '',
      row.listPrice?.state || 'absent', row.listPrice?.amount ?? null,
      row.finalPrice?.state || 'absent', row.finalPrice?.amount ?? null]);
    const group = job.barcodeGroups.get(row.barcode);
    if (!group) {
      job.barcodeGroups.set(row.barcode, { signature, count: 1, conflict: false });
      continue;
    }
    group.count += 1;
    job.summary.duplicateRows += 1;
    if (!group.conflict && group.signature !== signature) {
      group.conflict = true;
      job.summary.conflictCodes += 1;
      newConflictBarcodes.push(row.barcode);
    }
    if (group.conflict) {
      row.conflictState = 'unresolved';
      row.issues = [...new Set([...(row.issues || []), 'duplicate_barcode_price_or_presentation_conflict'])];
    }
  }
  job.nextOffset = end;
  const done = end >= getRowCount(job);
  postProgress({ phase: 'preparing', progress: done ? 100 : Math.round((end / getRowCount(job)) * 100) });
  return { rows, nextOffset: end, done, conflictBarcodes: [...new Set(newConflictBarcodes)], summary: { ...job.summary,
    total: job.summary.valid + job.summary.incomplete + job.summary.invalid + job.summary.ignored } };
};

const sendResult = (event, type, payload) => {
  const requestId = event.data?.requestId;
  self.postMessage({ type, requestId, jobId: event.data?.jobId, payload });
};

self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || typeof message !== 'object' || typeof message.requestId !== 'string'
    || typeof message.jobId !== 'string' || message.requestId.length > 100 || message.jobId.length > 100) return;
  const postProgress = (progress) => self.postMessage({
    type: 'PROGRESS', requestId: message.requestId, jobId: message.jobId, payload: progress
  });
  Promise.resolve().then(async () => {
    if (message.type === 'HASH_EVIDENCE_BATCH') {
      if (!Array.isArray(message.records) || message.records.length < 1 || message.records.length > 250) {
        throw fail('SUPPLIER_EVIDENCE_BATCH_INVALID');
      }
      const bytes = new TextEncoder().encode(message.records.map(stableJson).join('\n'));
      const result = await sha256(bytes.buffer);
      sendResult(event, 'RESULT', { digest: result });
      return;
    }
    if (message.type === 'ANALYZE') {
      if (activeJob) throw fail(FAILURE.WORKER_CONTEXT);
      const result = await analyzeFile(message, postProgress);
      sendResult(event, 'RESULT', result);
      return;
    }
    if (message.type === 'BATCH') {
      const result = processBatch(message, postProgress);
      sendResult(event, 'RESULT', result);
      return;
    }
    if (message.type === 'INSPECT_SHEET') {
      if (!activeJob || message.jobId !== activeJob.id) throw fail(FAILURE.WORKER_CONTEXT);
      chooseSheet(activeJob, message.sheetName);
      sendResult(event, 'RESULT', analyzeSelectedSheet(activeJob));
      return;
    }
    if (message.type === 'INSPECT_HEADER') {
      if (!activeJob || message.jobId !== activeJob.id) throw fail(FAILURE.WORKER_CONTEXT);
      if (activeJob.format === 'xlsx') chooseSheet(activeJob, message.sheetName);
      const rowNumber = Number(message.rowNumber);
      const rowCount = getRowCount(activeJob);
      if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > rowCount) throw fail(FAILURE.MAPPING);
      const values = readGridRow(activeJob, rowNumber - 1, getColumnCount(activeJob)).map((cell) => cell.value);
      sendResult(event, 'RESULT', { rowNumber, values });
      return;
    }
    if (message.type === 'PREVIEW') {
      if (!activeJob || message.jobId !== activeJob.id) throw fail(FAILURE.WORKER_CONTEXT);
      sendResult(event, 'RESULT', previewRows(activeJob, message.offset, message.count, message.sheetName));
      return;
    }
    throw fail(FAILURE.WORKER_CONTEXT);
  }).catch((error) => {
    sendResult(event, 'ERROR', { code: error?.code || 'SUPPLIER_WORKER_FAILED' });
  });
});

self.postMessage({ type: 'READY' });
