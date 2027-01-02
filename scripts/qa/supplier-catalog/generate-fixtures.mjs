import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as XLSX from 'xlsx';

const destination = process.argv[2];
if (!destination) throw new Error('usage: node scripts/qa/supplier-catalog/generate-fixtures.mjs <output-directory>');
const outputDirectory = path.resolve(destination);
await mkdir(outputDirectory, { recursive: true });

const spreadsheetText = (count, { shifted = false, bom = false } = {}) => {
  const lines = shifted ? [
    'Lista semanal sintética de proveedor',
    'Datos de prueba, no comerciales',
    'Vigencia declarada: 21–26 de diciembre de 2026',
    ''
  ] : [];
  lines.push('Código de barras;Descripción;Presentación;Precio lista;Moneda;Promoción;Desde;Hasta;Precio final');
  for (let index = 1; index <= count; index += 1) {
    const barcode = String(index).padStart(13, '0');
    const description = `Producto sintético ${index}; caja con tilde áéíóú`;
    const listPrice = index % 2 ? '$1,234.50' : '1.234,56';
    const finalPrice = index % 2 ? '1.099,25' : '1,199.25';
    lines.push(`${barcode};"${description}";Caja con 12;${listPrice};MXN;Promoción de prueba;21/12/2026;26/12/2026;${finalPrice}`);
  }
  const text = lines.join('\r\n');
  return bom ? `\uFEFF${text}` : text;
};

const edgeCases = [
  'Código;Descripción;Presentación;Precio lista;Moneda;Promoción;Desde;Hasta;Precio final',
  '0000000000010;Ceros iniciales;Caja;0.00;MXN;;; ;0',
  ';Código ausente;Pieza;;MXN;;; ;12,50',
  '0000000000012;Importe ambiguo;Caja;1,234;MXN;;; ;1,234',
  '0000000000013;Moneda contradictoria;Caja;10.00;USD;;; ;8.50',
  '0000000000014;Fórmula literal no ejecutada;Caja;=SUM(1,2);MXN;;; ;9.00',
  '0000000000015;Promoción con mes distinto;Caja;20.00;MXN;2x1;01/09/2026;26/09/2026;18.00',
  '0000000000015;Mismo código otra presentación;Botella con 10;20.00;MXN;;; ;18.00',
  '0000000000016;"Campo citado, con coma";Caja;"$1,234.50";MXN;;; ;"1.099,25"'
].join('\r\n');

const files = [
  { name: 'supplier-esmx-1967.csv', count: 1_967, shifted: true, bom: true },
  { name: 'supplier-10000.csv', count: 10_000 },
  { name: 'supplier-20000.csv', count: 20_000 },
  { name: 'supplier-edge-cases.csv', count: 8, text: edgeCases }
];

const workbook = XLSX.utils.book_new();
const worksheet = XLSX.utils.aoa_to_sheet([
  ['Lista semanal sintética'],
  ['Código de barras', 'Descripción', 'Precio lista', 'Precio final'],
  [1234567890123, 'Código numérico con riesgo de ceros perdidos', 12.5, null],
  ['0001234567890', 'Resultado de fórmula almacenado para revisión', 20, null]
]);
worksheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }];
worksheet.D3 = { t: 'n', f: 'C3*0.9' };
worksheet.D4 = { t: 'n', f: 'C4*0.9', v: 18, z: '0.00' };
XLSX.utils.book_append_sheet(workbook, worksheet, 'Lista');
const xlsxPath = path.join(outputDirectory, 'supplier-xlsx-formula-safety.xlsx');
const xlsxBytes = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
await writeFile(xlsxPath, xlsxBytes);

const fullWorkbook = XLSX.utils.book_new();
const fullRows = [
  ['Lista semanal sintética de proveedor'],
  [],
  ['Vigencia de prueba: 21–26 de diciembre de 2026'],
  ['Código de barras', 'Descripción', 'Presentación', 'Precio lista', 'Moneda', 'Promoción', 'Desde', 'Hasta', 'Precio final']
];
for (let index = 1; index <= 1_967; index += 1) {
  fullRows.push([
    String(index).padStart(13, '0'),
    `Producto sintético ${index} con tilde áéíóú`,
    'Caja con 12',
    index % 2 ? 1_234.5 : '1.234,56',
    'MXN',
    'Promoción de prueba',
    '21/12/2026',
    '26/12/2026',
    index % 2 ? 1_099.25 : '1.099,25'
  ]);
}
const fullWorksheet = XLSX.utils.aoa_to_sheet(fullRows);
fullWorksheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 8 } }];
for (let row = 4; row < fullRows.length; row += 1) {
  for (const column of ['D', 'I']) {
    const cell = fullWorksheet[`${column}${row + 1}`];
    if (cell?.t === 'n') cell.z = '$#,##0.00';
  }
}
XLSX.utils.book_append_sheet(fullWorkbook, fullWorksheet, 'Lista');
const fullXlsxBytes = XLSX.write(fullWorkbook, { bookType: 'xlsx', type: 'buffer', compression: true });
const fullXlsxPath = path.join(outputDirectory, 'supplier-esmx-1967.xlsx');
await writeFile(fullXlsxPath, fullXlsxBytes);

const manifest = { purpose: 'Synthetic supplier catalog QA data; no commercial records.', files: [] };
for (const fixture of files) {
  const text = fixture.text || spreadsheetText(fixture.count, fixture);
  const data = fixture.bom ? Buffer.from(text, 'utf8') : Buffer.from(text, 'utf8');
  const outputPath = path.join(outputDirectory, fixture.name);
  await writeFile(outputPath, data);
  manifest.files.push({ name: fixture.name, bytes: data.byteLength, rows: fixture.count || 8 });
}
manifest.files.push({ name: path.basename(xlsxPath), bytes: xlsxBytes.byteLength, rows: 4 });
manifest.files.push({ name: path.basename(fullXlsxPath), bytes: fullXlsxBytes.byteLength, rows: 1_967 });
await writeFile(path.join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ outputDirectory, files: manifest.files }, null, 2)}\n`);
