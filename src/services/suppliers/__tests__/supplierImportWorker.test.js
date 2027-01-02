// @vitest-environment node
import 'fake-indexeddb/auto';
import * as XLSX from 'xlsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

const loadWorker = async () => {
  const handlers = new Map();
  const messages = [];
  vi.stubGlobal('self', {
    addEventListener: (type, handler) => handlers.set(type, handler),
    postMessage: (message) => messages.push(message)
  });
  vi.resetModules();
  await import('../../../workers/supplierImport.worker.js');
  return { handlers, messages };
};

const send = async (harness, request) => {
  harness.handlers.get('message')({ data: request });
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    const response = harness.messages.find((message) => message.requestId === request.requestId
      && ['RESULT', 'ERROR'].includes(message.type));
    if (response) {
      harness.messages.splice(harness.messages.indexOf(response), 1);
      if (response.type === 'ERROR') throw Object.assign(new Error(response.payload?.code), response.payload);
      return response.payload;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('WORKER_RESPONSE_TIMEOUT');
};

const csvFixture = (count, { titleRows = true } = {}) => {
  const rows = titleRows ? ['Lista semanal de proveedor', 'Farmacia de prueba', 'Vigencia: 21-26 diciembre', ''] : [];
  rows.push('Código de barras;Descripción;Precio lista;Promoción;Precio final');
  for (let index = 1; index <= count; index += 1) {
    rows.push(`${String(index).padStart(13, '0')};Producto sintético ${index};$1,234.50;Promoción;1.099,25`);
  }
  return rows.join('\r\n');
};

const bufferOf = (text) => new TextEncoder().encode(text).buffer;

describe('supplier import worker', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('avoids redundant batch progress and releases the workbook for durable-progress consumers', async () => {
    const harness = await loadWorker();
    const jobId = 'one-pass';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'open', jobId,
      fileName: 'test.csv', arrayBuffer: bufferOf(csvFixture(250, { titleRows: false })) });
    const batch = { type: 'BATCH', jobId, count: 200, headerRow: analysis.guessedHeaderRow,
      sheetName: 'CSV', mapping: { barcode: 0, description: 1, listPrice: 2, promotion: 3, finalPrice: 4 },
      options: { currency: 'MXN' }, durableProgress: true };
    const first = await send(harness, { ...batch, requestId: 'first', offset: 0 });
    const last = await send(harness, { ...batch, requestId: 'last', offset: first.nextOffset });
    expect(last.done).toBe(true);
    expect(first.rows.length + last.rows.length).toBe(250);
    expect(harness.messages.filter(m => ['first', 'last'].includes(m.requestId))).toHaveLength(0);
    await expect(send(harness, { type: 'PREVIEW', jobId, requestId: 'late', offset: 0, count: 1 }))
      .rejects.toThrow();
  });

  it('parses a shifted es-MX semicolon CSV with 1,967 text barcodes in bounded batches', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-csv-1967';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'analyze-1', jobId,
      fileName: 'lista semanal.csv', arrayBuffer: bufferOf(csvFixture(1_967)) });
    expect(analysis).toMatchObject({ format: 'csv', delimiter: ';', rowCount: 1_972, guessedHeaderRow: 5 });
    expect(analysis.headerCandidates[analysis.guessedHeaderRow - 1].values[0]).toBe('Código de barras');

    const rows = [];
    let offset = 0;
    let batchNumber = 0;
    while (offset < analysis.rowCount) {
      const batch = await send(harness, { type: 'BATCH', requestId: `batch-${batchNumber}`, jobId,
        offset, count: 200, headerRow: analysis.guessedHeaderRow, sheetName: 'CSV',
        mapping: { barcode: 0, description: 1, listPrice: 2, promotion: 3, finalPrice: 4 },
        options: { currency: 'MXN' } });
      expect(batch.rows.length).toBeLessThanOrEqual(200);
      rows.push(...batch.rows);
      offset = batch.nextOffset;
      batchNumber += 1;
    }
    expect(rows).toHaveLength(1_967);
    expect(rows.every((row) => row.quality === 'valid')).toBe(true);
    expect(rows[0]).toMatchObject({ barcode: '0000000000001', finalPrice: { state: 'valid', amount: '1099.25' } });
    expect(rows.at(-1).barcode).toBe('0000000001967');
    expect(batchNumber).toBeGreaterThan(1);
  });

  it('parses a shifted, merged-header XLSX with 1,967 rows and preserves text barcodes and formatted prices', async () => {
    const workbook = XLSX.utils.book_new();
    const values = [
      ['Lista semanal sintética'],
      [],
      ['Vigencia de prueba: 21–26 de diciembre de 2026'],
      ['Código de barras', 'Descripción', 'Precio lista', 'Precio final']
    ];
    for (let index = 1; index <= 1_967; index += 1) {
      values.push([
        String(index).padStart(13, '0'),
        `Producto sintético ${index} con acento áéíóú`,
        index % 2 ? 1_234.5 : '1.234,56',
        index % 2 ? 1_099.25 : '1.099,25'
      ]);
    }
    const worksheet = XLSX.utils.aoa_to_sheet(values);
    worksheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }];
    for (let row = 4; row < values.length; row += 1) {
      for (const column of ['C', 'D']) {
        const cell = worksheet[`${column}${row + 1}`];
        if (cell?.t === 'n') cell.z = '$#,##0.00';
      }
    }
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Lista');
    const array = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const arrayBuffer = array instanceof ArrayBuffer
      ? array : array.buffer.slice(array.byteOffset, array.byteOffset + array.byteLength);
    const harness = await loadWorker();
    const jobId = 'worker-xlsx-1967';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'xlsx-1967-analyze', jobId,
      fileName: 'lista-esmx-1967.xlsx', arrayBuffer });
    expect(analysis).toMatchObject({ format: 'xlsx', rowCount: 1_971, guessedHeaderRow: 4,
      columnCount: 4, sheets: ['Lista'] });

    let offset = 0;
    let rowsSeen = 0;
    let first = null;
    let last = null;
    let batchNumber = 0;
    while (offset < analysis.rowCount) {
      const batch = await send(harness, { type: 'BATCH', requestId: `xlsx-1967-${batchNumber}`, jobId,
        offset, count: 200, headerRow: analysis.guessedHeaderRow, sheetName: 'Lista',
        mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 }, options: { currency: 'MXN' } });
      if (!first) first = batch.rows[0];
      if (batch.rows.length) last = batch.rows.at(-1);
      rowsSeen += batch.rows.length;
      offset = batch.nextOffset;
      batchNumber += 1;
    }
    expect(rowsSeen).toBe(1_967);
    expect(first).toMatchObject({ barcode: '0000000000001', quality: 'valid',
      listPrice: { state: 'valid', amount: '1234.5' }, finalPrice: { state: 'valid', amount: '1099.25' } });
    expect(last).toMatchObject({ barcode: '0000000001967', quality: 'valid' });
    expect(batchNumber).toBeGreaterThan(1);
  });

  it('classifies currency conflicts and Farmalive N/A promotion markers without changing prices', async () => {
    const harness = await loadWorker();
    const source = [
      'Código;Descripción;Precio lista;Promoción;Periodo promocional;Precio final',
      '7509546039152;CREMA DENT COLGATE MFP 22 ML;18.20;N/A;N/A;17.84',
      '7509546039153;Oferta con fecha;18.20;N/A;01 al 26 de diciembre de 2026;17.84',
      '7509546039154;Promoción abierta;18.20;2x1;;17.84',
      '7509546039155;Periodo contradictorio;18.20;3%;septiembre 2026;17.84',
      '7509546039156;USD contradictorio;USD €100;3%;;USD €90',
      '7509546039157;EUR contradictorio;EUR £100;3%;;EUR £90',
      '7509546039158;EUR válido;€100;3%;;€90',
      '7509546039159;Dólar contextual MXN;$100;N/A;N/A;$90',
      '7509546039160;Dólar contextual USD;$100;N/A;N/A;$90'
    ].join('\r\n');
    const jobId = 'worker-r11-evidence';
    const analyzed = await send(harness, { type: 'ANALYZE', requestId: 'r11-analyze', jobId,
      fileName: 'farmalive-r11.csv', arrayBuffer: bufferOf(source) });
    const batch = await send(harness, { type: 'BATCH', requestId: 'r11-batch', jobId, offset: 0, count: 100,
      headerRow: 1, sheetName: 'CSV', mapping: { barcode: 0, description: 1, listPrice: 2,
        promotion: 3, promotionPeriod: 4, finalPrice: 5 },
      options: { currency: 'MXN', listValidFrom: '2026-12-21', listValidTo: '2026-12-26' } });
    expect(analyzed.rowCount).toBe(10);
    expect(batch.rows[0]).toMatchObject({ quality: 'valid', finalPrice: { amount: '17.84' },
      promotion: '', promotionPeriod: '', promotionValidityState: 'not_applicable',
      fieldEvidence: { promotion: { raw: 'N/A' }, promotionPeriod: { raw: 'N/A' } } });
    expect(batch.rows[1].issues).toContain('promotion_marker_date_contradiction');
    expect(batch.rows[2].promotionValidityState).toBe('unknown');
    expect(batch.rows[3].issues).toContain('promotion_list_date_discrepancy');
    expect(batch.rows[4]).toMatchObject({ quality: 'invalid', issues: expect.arrayContaining(['currency_contradiction']),
      listPrice: { currencyEvidence: { contradictory: true } }, finalPrice: { currencyEvidence: { contradictory: true } } });
    expect(batch.rows[5]).toMatchObject({ quality: 'invalid', issues: expect.arrayContaining(['currency_contradiction']) });
    expect(batch.rows[6]).toMatchObject({ quality: 'invalid', issues: expect.arrayContaining(['currency_contradiction']) });
    expect(batch.rows[7]).toMatchObject({ quality: 'valid', currency: 'MXN' });

    const validCurrencyCases = [
      { currency: 'EUR', amount: '€100', code: '7509546039161' },
      { currency: 'USD', amount: 'USD $100', code: '7509546039162' }
    ];
    for (const [index, item] of validCurrencyCases.entries()) {
      const validHarness = await loadWorker();
      const validJobId = `worker-r11-${item.currency}`;
      const validSource = `Código;Descripción;Precio lista;Precio final\r\n${item.code};Control válido;${item.amount};${item.amount}`;
      await send(validHarness, { type: 'ANALYZE', requestId: `r11-valid-analyze-${index}`, jobId: validJobId,
        fileName: `valid-${item.currency}.csv`, arrayBuffer: bufferOf(validSource) });
      const validBatch = await send(validHarness, { type: 'BATCH', requestId: `r11-valid-batch-${index}`,
        jobId: validJobId, offset: 0, count: 100, headerRow: 1, sheetName: 'CSV',
        mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 }, options: { currency: item.currency } });
      expect(validBatch.rows[0]).toMatchObject({ quality: 'valid', currency: item.currency });
    }
  });

  it('handles 20,000 rows and rejects excess rows instead of truncating', async () => {
    const tenK = await loadWorker();
    const tenKId = 'worker-csv-10000';
    const tenKAnalysis = await send(tenK, { type: 'ANALYZE', requestId: 'analyze-10k', jobId: tenKId,
      fileName: 'lista-10000.csv', arrayBuffer: bufferOf(csvFixture(10_000, { titleRows: false })) });
    expect(tenKAnalysis.rowCount).toBe(10_001);
    let tenKOffset = 0;
    let tenKProductRows = 0;
    let tenKRequest = 0;
    let tenKLastBatch;
    while (tenKOffset < tenKAnalysis.rowCount) {
      const batch = await send(tenK, { type: 'BATCH', requestId: `10k-${tenKRequest}`, jobId: tenKId,
        offset: tenKOffset, count: 200, headerRow: 1, sheetName: 'CSV',
        mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 4 }, options: { currency: 'MXN' } });
      tenKProductRows += batch.rows.length;
      tenKOffset = batch.nextOffset;
      tenKRequest += 1;
      tenKLastBatch = batch;
    }
    expect(tenKProductRows).toBe(10_000);
    expect(tenKLastBatch.summary).toMatchObject({ total: 10_000, valid: 10_000, incomplete: 0, invalid: 0 });

    const harness = await loadWorker();
    const jobId = 'worker-csv-20000';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'analyze-20k', jobId,
      fileName: 'lista.csv', arrayBuffer: bufferOf(csvFixture(20_000, { titleRows: false })) });
    expect(analysis.rowCount).toBe(20_001);
    let offset = 0;
    let productRows = 0;
    let requestNumber = 0;
    let lastBatch;
    while (offset < analysis.rowCount) {
      const batch = await send(harness, { type: 'BATCH', requestId: `20k-${requestNumber}`, jobId,
        offset, count: 200, headerRow: 1, sheetName: 'CSV',
        mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 4 }, options: { currency: 'MXN' } });
      productRows += batch.rows.length;
      offset = batch.nextOffset;
      requestNumber += 1;
      lastBatch = batch;
    }
    expect(productRows).toBe(20_000);
    expect(lastBatch.summary).toMatchObject({ total: 20_000, valid: 20_000, incomplete: 0, invalid: 0 });

    const tooManyHarness = await loadWorker();
    await expect(send(tooManyHarness, { type: 'ANALYZE', requestId: 'too-many', jobId: 'too-many-job',
      fileName: 'overflow.csv', arrayBuffer: bufferOf(csvFixture(20_001, { titleRows: false })) }))
      .rejects.toMatchObject({ code: 'SUPPLIER_FILE_LIMIT_EXCEEDED' });
  });

  it('keeps formula results as evidence, marks numeric barcodes uncertain, and does not evaluate formulas', async () => {
    const workbook = XLSX.utils.book_new();
    const worksheet = XLSX.utils.aoa_to_sheet([
      ['Lista farmacéutica'],
      ['Código de barras', 'Descripción', 'Precio lista', 'Precio final'],
      [1234567890123, 'Producto numérico', 12.5, null],
      ['0001234567890', 'Producto con fórmula', 20, null]
    ]);
    worksheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }];
    worksheet.D3 = { t: 'n', f: 'C3*0.9' };
    worksheet.D4 = { t: 'n', f: 'C4*0.9', v: 18, z: '0.00' };
    worksheet['!ref'] = 'A1:D4';
    XLSX.utils.book_append_sheet(workbook, worksheet, 'Lista');
    const array = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
    const arrayBuffer = array instanceof ArrayBuffer
      ? array : array.buffer.slice(array.byteOffset, array.byteOffset + array.byteLength);
    const harness = await loadWorker();
    const jobId = 'worker-xlsx-formulas';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'xlsx-analyze', jobId,
      fileName: 'lista.xlsx', arrayBuffer });
    expect(analysis.sheets).toEqual(['Lista']);
    const batch = await send(harness, { type: 'BATCH', requestId: 'xlsx-batch', jobId, offset: 0, count: 100,
      headerRow: 2, sheetName: 'Lista', mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 }, options: { currency: 'MXN' } });
    expect(batch.rows).toHaveLength(2);
    expect(batch.rows[0]).toMatchObject({ quality: 'incomplete', barcodeState: 'unknown',
      issues: expect.arrayContaining(['numeric_excel_barcode_may_have_lost_leading_zeroes']) });
    expect(batch.rows[1]).toMatchObject({ quality: 'incomplete', barcode: '0001234567890',
      issues: expect.arrayContaining(['stored_formula_result_requires_review']),
      fieldEvidence: { finalPrice: { source: 'stored_formula_result', raw: '18.00' } } });
    expect(batch.rows[0]).toMatchObject({ finalPrice: { state: 'unknown', amount: null },
      issues: expect.arrayContaining(['price_value_unknown']) });
  });

  it('flags promotion dates that disagree with list validity and keeps monthless periods unknown', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-promotion-dates';
    const text = [
      'Código;Descripción;Precio lista;Promoción;Precio final;Inicio promoción;Fin promoción',
      '0000000000001;Producto A;20;2x1;18;01/09/2026;26/09/2026',
      '0000000000002;Producto B;20;01 al 26;18;;'
    ].join('\n');
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'promo-analyze', jobId,
      fileName: 'promos.csv', arrayBuffer: bufferOf(text) });
    const batch = await send(harness, { type: 'BATCH', requestId: 'promo-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, listPrice: 2, promotion: 3, finalPrice: 4,
        promotionValidFrom: 5, promotionValidTo: 6 },
      options: { currency: 'MXN', listValidFrom: '2026-12-21', listValidTo: '2026-12-26' } });
    expect(analysis.rowCount).toBe(3);
    expect(batch.rows[0]).toMatchObject({ quality: 'incomplete', promotionValidityState: 'confirmed',
      issues: expect.arrayContaining(['promotion_list_date_discrepancy']) });
    expect(batch.rows[1]).toMatchObject({ promotionValidityState: 'unknown' });
  });

  it('detects month names in promotion text and summarizes duplicate barcode conflicts', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-duplicate-promotions';
    const text = [
      'Código;Descripción;Presentación;Precio lista;Promoción;Precio final',
      '0000000000001;Producto A;caja;20;Del 01 al 26 de septiembre de 2026;18',
      '0000000000001;Producto A;caja;20;2x1;18',
      '0000000000001;Producto A;pieza;22;2x1;19'
    ].join('\n');
    await send(harness, { type: 'ANALYZE', requestId: 'duplicate-analyze', jobId,
      fileName: 'promos-duplicate.csv', arrayBuffer: bufferOf(text) });
    const batch = await send(harness, { type: 'BATCH', requestId: 'duplicate-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, presentation: 2, listPrice: 3, promotion: 4, finalPrice: 5 },
      options: { currency: 'MXN', listValidFrom: '2026-12-21', listValidTo: '2026-12-26' } });
    expect(batch.rows[0]).toMatchObject({ promotionValidityState: 'unknown',
      issues: expect.arrayContaining(['promotion_list_date_discrepancy']) });
    expect(batch.summary).toMatchObject({ total: 3, valid: 2, incomplete: 1, duplicateRows: 2, conflictCodes: 1 });
    expect(batch.conflictBarcodes).toEqual(['0000000000001']);
    expect(batch.rows[2]).toMatchObject({ conflictState: 'unresolved',
      issues: expect.arrayContaining(['duplicate_barcode_price_or_presentation_conflict']) });
  });

  it.each([
    ['archivo.pdf', new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer],
    ['archivo.xls', new Uint8Array([0xd0, 0xcf, 0x11, 0xe0]).buffer]
  ])('rejects unsupported %s without treating it as CSV', async (fileName, arrayBuffer) => {
    const harness = await loadWorker();
    await expect(send(harness, { type: 'ANALYZE', requestId: 'unsupported', jobId: 'unsupported-job', fileName, arrayBuffer }))
      .rejects.toMatchObject({ code: 'SUPPLIER_FORMAT_UNSUPPORTED' });
  });

  it('rejects explicit price currency contradictions while retaining source evidence', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-currency-evidence';
    const analysis = await send(harness, { type: 'ANALYZE', requestId: 'currency-analyze', jobId,
      fileName: 'currency.csv', arrayBuffer: bufferOf('Código;Descripción;Precio lista;Precio final\n0001;Producto;USD 100;USD 90') });
    const batch = await send(harness, { type: 'BATCH', requestId: 'currency-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 },
      options: { currency: 'MXN' } });
    expect(analysis.rowCount).toBe(2);
    expect(batch.rows[0]).toMatchObject({ quality: 'invalid', currency: 'MXN', issues: ['currency_contradiction'],
      listPrice: { amount: '100', currencyEvidence: { code: 'USD' } },
      finalPrice: { amount: '90', currencyEvidence: { code: 'USD' } },
      fieldEvidence: { listPrice: { raw: 'USD 100' }, finalPrice: { raw: 'USD 90' } } });
  });

  it('accepts matching explicit currencies and ambiguous dollar symbols only under the confirmed list currency', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-currency-matches';
    await send(harness, { type: 'ANALYZE', requestId: 'currency-match-analyze', jobId, fileName: 'currencies.csv',
      arrayBuffer: bufferOf('Código;Descripción;Precio lista;Precio final\n0001;USD igual;USD 100;USD 90\n0002;Euro no igual;EUR 100;EUR 90\n0003;Símbolo ambiguo;$100;$90\n0004;Precio ausente;100;') });
    const batch = await send(harness, { type: 'BATCH', requestId: 'currency-match-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3 }, options: { currency: 'USD' } });
    expect(batch.rows[0]).toMatchObject({ quality: 'valid', currency: 'USD', finalPrice: { amount: '90' } });
    expect(batch.rows[1]).toMatchObject({ quality: 'invalid', currency: 'USD', issues: ['currency_contradiction'] });
    expect(batch.rows[2]).toMatchObject({ quality: 'valid', currency: 'USD', finalPrice: { amount: '90', currencyEvidence: { symbol: '$', code: null } } });
    expect(batch.rows[3]).toMatchObject({ quality: 'incomplete', finalPrice: { state: 'absent', amount: null } });
  });

  it('keeps Farmalive promotion text separate from its ambiguous period and never recalculates final price', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-farmalive';
    await send(harness, { type: 'ANALYZE', requestId: 'farmalive-analyze', jobId, fileName: 'farmalive.csv',
      arrayBuffer: bufferOf('Código barras;Descripción;Precio Lista;PROMOCIÓN ESPECIAL;PERIODO PROMOCIÓN SEPTIEMBRE 2026.;PRECIO DE VENTA FINAL\n7501234567890;ENSURE ADVANCE CHOCOLATE 237 ML;52.50;3%;SEPTIEMBRE 2026.;49.88') });
    const batch = await send(harness, { type: 'BATCH', requestId: 'farmalive-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, listPrice: 2, promotion: 3, promotionPeriod: 4, finalPrice: 5 },
      options: { currency: 'MXN' } });
    expect(batch.rows[0]).toMatchObject({ description: 'ENSURE ADVANCE CHOCOLATE 237 ML',
      listPrice: { state: 'valid', amount: '52.5' }, finalPrice: { state: 'valid', amount: '49.88' },
      promotion: '3%', promotionPeriod: 'SEPTIEMBRE 2026.', promotionValidityState: 'unknown' });
    expect(batch.rows[0].promotionValidFrom).toBeNull();
    expect(batch.rows[0].promotionValidTo).toBeNull();
  });

  it('classifies N/A as an explicit no-promotion marker and keeps blank promotion unknown', async () => {
    const harness = await loadWorker();
    const jobId = 'worker-promo-markers';
    await send(harness, { type: 'ANALYZE', requestId: 'promo-marker-analyze', jobId, fileName: 'promo.csv',
      arrayBuffer: bufferOf('Código;Descripción;Precio lista;Precio final;Promoción\n0001;Normal;20;20;N/A\n0002;Sin evidencia;20;20;') });
    const batch = await send(harness, { type: 'BATCH', requestId: 'promo-marker-batch', jobId, offset: 0,
      count: 100, headerRow: 1, sheetName: 'CSV',
      mapping: { barcode: 0, description: 1, listPrice: 2, finalPrice: 3, promotion: 4 },
      options: { currency: 'MXN' } });
    expect(batch.rows[0]).toMatchObject({ promotion: '', promotionValidityState: 'not_applicable',
      fieldEvidence: { promotion: { raw: 'N/A' } }, quality: 'valid' });
    expect(batch.rows[1]).toMatchObject({ promotion: '', promotionValidityState: 'unknown', quality: 'valid' });
  });
});
