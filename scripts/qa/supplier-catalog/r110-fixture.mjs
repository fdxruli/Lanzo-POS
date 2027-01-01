import * as XLSX from 'xlsx';

export function fixture(i) {
  const data = [
    ['Código de barras', 'Descripción', 'Presentación', 'Precio lista', 'Promoción', 'Periodo', 'Precio final']
  ];
  for (let n = 1; n <= 1967; n++)
    data.push([
      String(n).padStart(13, '0'),
      'Café semanal ' + String(n).padStart(4, '0'),
      'pieza',
      '18.20',
      'N/A',
      'N/A',
      10 + i + '.84'
    ]);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(data), 'Lista');
  return {
    name: i + '.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: XLSX.write(book, { type: 'buffer', bookType: 'xlsx', compression: true })
  };
}
