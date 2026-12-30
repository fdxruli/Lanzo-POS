import { describe, expect, it } from 'vitest';
import { getCashClosingModeLabel } from './cashClosingPresentation';

describe('getCashClosingModeLabel', () => {
  it.each([
    ['normal', 'Cierre ordinario'],
    [' ADMIN_AUDITED ', 'Cierre administrativo auditado'],
    ['admin_unverified', 'Cierre administrativo sin conteo']
  ])('labels the recognized mode %s', (mode, expected) => {
    expect(getCashClosingModeLabel(mode)).toBe(expected);
  });

  it.each([
    [null, 'Modalidad no disponible'],
    [undefined, 'Modalidad no disponible'],
    ['', 'Modalidad no disponible'],
    ['   ', 'Modalidad no disponible'],
    ['null', 'Modalidad no disponible'],
    ['undefined', 'Modalidad no disponible'],
    [12, 'Modalidad no disponible'],
    [false, 'Modalidad no disponible'],
    [{}, 'Modalidad no disponible'],
    ['future_contract_value', 'Modalidad no reconocida'],
    ['constructor', 'Modalidad no reconocida'],
    ['__proto__', 'Modalidad no reconocida'],
    ['toString', 'Modalidad no reconocida'],
    ['hasOwnProperty', 'Modalidad no reconocida']
  ])('returns a safe neutral label for %s', (mode, expected) => {
    expect(getCashClosingModeLabel(mode)).toBe(expected);
  });
});
