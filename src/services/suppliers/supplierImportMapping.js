import { normalizeSupplierSearchName } from './supplierImportRules';

const normalizeHeader = (value) => normalizeSupplierSearchName(value)
  .replace(/[_-]+/g, ' ').replace(/[^a-z0-9 ]/g, '').trim();

const HEADER_MATCHES = Object.freeze({
  barcode: ['codigo de barras', 'codigo barras', 'ean', 'upc', 'gtin'],
  description: ['descripcion', 'producto', 'articulo', 'nombre'],
  presentation: ['presentacion', 'unidad', 'contenido', 'empaque'],
  listPrice: ['precio de lista', 'precio lista', 'precio regular', 'lista'],
  finalPrice: ['precio de venta final', 'precio venta final', 'precio final', 'precio neto', 'importe final'],
  currency: ['moneda', 'currency'],
  promotion: ['promocion especial', 'promocion', 'oferta', 'descuento'],
  promotionPeriod: ['periodo promocion', 'periodo de promocion', 'vigencia promocion'],
  promotionValidFrom: ['inicio promocion', 'promocion desde', 'vigencia inicio'],
  promotionValidTo: ['fin promocion', 'promocion hasta', 'vigencia fin']
});

export const SUPPLIER_MAPPING_FIELDS = Object.freeze(Object.keys(HEADER_MATCHES));

export const suggestSupplierMapping = (headers) => {
  const normalized = (Array.isArray(headers) ? headers : []).map(normalizeHeader);
  const mapping = Object.fromEntries(SUPPLIER_MAPPING_FIELDS.map((field) => {
    const index = normalized.findIndex((header) => {
      if (field === 'promotion' && /\b(?:periodo|vigencia)\b/.test(header)) return false;
      return HEADER_MATCHES[field].some((needle) => header.includes(needle));
    });
    return [field, index >= 0 ? index : null];
  }));
  if (mapping.listPrice !== null && mapping.finalPrice === mapping.listPrice) mapping.finalPrice = null;
  return mapping;
};
