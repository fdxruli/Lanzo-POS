import { describe, expect, it } from 'vitest';
import {
  normalizeBusinessType,
  normalizeBusinessTypes,
  resolveBusinessType,
  resolveBusinessTypes
} from '../businessType';

describe('businessType normalization', () => {
  it('normalizes food service aliases', () => {
    expect(normalizeBusinessType('food_service')).toBe('food_service');
    expect(normalizeBusinessType('restaurante')).toBe('food_service');
    expect(normalizeBusinessType('dark-kitchen')).toBe('food_service');
    expect(normalizeBusinessType('cocina')).toBe('food_service');
  });

  it('normalizes pharmacy aliases', () => {
    expect(normalizeBusinessType('farmacia')).toBe('farmacia');
    expect(normalizeBusinessType('pharmacy')).toBe('farmacia');
    expect(normalizeBusinessType('drogueria')).toBe('farmacia');
  });

  it('normalizes fruit and vegetable aliases', () => {
    expect(normalizeBusinessType('verduleria/fruteria')).toBe('verduleria/fruteria');
    expect(normalizeBusinessType('fruteria')).toBe('verduleria/fruteria');
    expect(normalizeBusinessType('verduleria')).toBe('verduleria/fruteria');
  });

  it('normalizes retail aliases and deduplicates arrays', () => {
    expect(normalizeBusinessType('tienda')).toBe('abarrotes');
    expect(normalizeBusinessType('minimarket')).toBe('abarrotes');
    expect(normalizeBusinessType('boutique')).toBe('apparel');
    expect(normalizeBusinessType('ferreteria')).toBe('hardware');
    expect(normalizeBusinessTypes(['tienda', 'abarrotes', 'farmacia'])).toEqual(['abarrotes', 'farmacia']);
  });

  it('distinguishes explicit General from missing and unknown rubros while retaining aliases', () => {
    expect(resolveBusinessType('General')).toMatchObject({ status: 'explicit_other', value: 'otro' });
    expect(resolveBusinessType('papelería')).toMatchObject({ status: 'explicit_other', value: 'otro' });
    expect(resolveBusinessType(null)).toMatchObject({ status: 'missing', value: null });
    expect(resolveBusinessType('rubro futuro')).toMatchObject({ status: 'unknown', value: null });
    expect(resolveBusinessTypes(['ropa/calzado', 'consultorio', 'rubro futuro']).map(({ value }) => value))
      .toEqual(['apparel', 'farmacia', null]);
  });
});

