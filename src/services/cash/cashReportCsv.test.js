import { describe, expect, it } from 'vitest';
import {
  createCashReportFilename,
  escapeCashReportCell,
  formatCashReportAmount,
  serializeCashReportCsv
} from './cashReportCsv';

describe('cash report CSV helpers', () => {
  it('keeps a recorded zero separate from a missing amount', () => {
    expect(formatCashReportAmount('0')).toBe('$0.00');
    expect(formatCashReportAmount(null)).toBe('No disponible');
    expect(formatCashReportAmount('not-money')).toBe('Dato no disponible');
  });

  it('escapes quotes, commas, and line breaks and neutralizes spreadsheet formulas in text', () => {
    expect(escapeCashReportCell('Caja, "sur"\nsegunda línea', { protectFormula: true }))
      .toBe('"Caja, ""sur""\nsegunda línea"');
    expect(escapeCashReportCell('  =HYPERLINK("https://example.invalid")', { protectFormula: true }))
      .toBe('"\'  =HYPERLINK(""https://example.invalid"")"');
    expect(escapeCashReportCell('\u00a0=2+2', { protectFormula: true })).toBe('"\'\u00a0=2+2"');
    expect(escapeCashReportCell('-$5.00')).toBe('"-$5.00"');
  });

  it('keeps UTF-8 content serializable with the existing quoted-cell format', () => {
    const csv = serializeCashReportCsv(['Concepto', 'Valor'], [
      { values: ['Responsable', '=2+2'], untrustedColumns: [1] },
      ['Diferencia', '-$0.50']
    ]);
    expect(csv).toBe('"Concepto","Valor"\n"Responsable","\'=2+2"\n"Diferencia","-$0.50"');
  });

  it('uses the commercial opening date and a safe session suffix in the filename', () => {
    expect(createCashReportFilename({
      id: 'session/a-123456789',
      fecha_apertura: '2026-12-09T01:00:00.000Z'
    }, 'America/Merida')).toBe('reporte_turno_caja_2026-12-08_23456789.csv');
    expect(createCashReportFilename({ id: 'id/with spaces', fecha_apertura: 'bad-date' }))
      .toBe('reporte_turno_caja_sin-fecha_thspaces.csv');
  });
});
