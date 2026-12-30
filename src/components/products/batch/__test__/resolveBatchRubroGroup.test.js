import { describe, expect, it } from 'vitest';
import {
  resolveBatchRubroGroup,
  resolveFeatureRubroContext
} from '../utils/resolveBatchRubroGroup';

describe('resolveFeatureRubroContext', () => {
  it('normaliza aliases de restaurante', () => {
    expect(resolveFeatureRubroContext('restaurante')).toBe('food_service');
    expect(resolveFeatureRubroContext('cafeteria')).toBe('food_service');
  });

  it('normaliza aliases de fruteria', () => {
    expect(resolveFeatureRubroContext('fruteria')).toBe('verduleria/fruteria');
    expect(resolveFeatureRubroContext('verduleria')).toBe('verduleria/fruteria');
  });

  it('distingue General explícito de un rubro ausente o desconocido', () => {
    expect(resolveFeatureRubroContext('General')).toBe('otro');
    expect(resolveFeatureRubroContext('otro')).toBe('otro');
    expect(resolveFeatureRubroContext(null)).toBeNull();
    expect(resolveFeatureRubroContext('desconocido')).toBeNull();
  });
});

describe('resolveBatchRubroGroup', () => {
  it('resuelve grupo pharmacy', () => {
    expect(resolveBatchRubroGroup('farmacia')).toBe('pharmacy');
    expect(resolveBatchRubroGroup('consultorio')).toBe('pharmacy');
  });

  it('resuelve grupo fruteria', () => {
    expect(resolveBatchRubroGroup('verduleria/fruteria')).toBe('fruteria');
  });

  it('resuelve grupo retail y conserva unknown si no hay evidencia del rubro', () => {
    expect(resolveBatchRubroGroup('apparel')).toBe('retail');
    expect(resolveBatchRubroGroup('General')).toBe('retail');
    expect(resolveBatchRubroGroup(undefined)).toBe('unknown');
    expect(resolveBatchRubroGroup('desconocido')).toBe('unknown');
  });

  it('maps every canonical rubric to its shared batch group', () => {
    expect(resolveBatchRubroGroup('abarrotes')).toBe('retail');
    expect(resolveBatchRubroGroup('farmacia')).toBe('pharmacy');
    expect(resolveBatchRubroGroup('restaurante')).toBe('restaurant');
    expect(resolveBatchRubroGroup('ferreteria')).toBe('retail');
    expect(resolveBatchRubroGroup('ropa y calzado')).toBe('retail');
    expect(resolveBatchRubroGroup('verduleria')).toBe('fruteria');
    expect(resolveBatchRubroGroup('otro')).toBe('retail');
  });
});
