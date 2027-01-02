import Big from 'big.js';
import { classifySupplierOffers, getSupplierListValidityStatus } from './supplierImportRules';

const normalizePresentation = (value) => String(value || '').normalize('NFKC').trim()
  .replace(/\s+/g, ' ').toLocaleLowerCase('es-MX');

const offerValidity = ({ offer, list, today, timeZone }) => {
  const listStatus = getSupplierListValidityStatus(list, today, timeZone);
  const classification = classifySupplierOffers({ list, today, timeZone })(offer);
  let reason = '';

  if (listStatus === 'expired') reason = 'Lista vencida';
  else if (listStatus === 'future') reason = 'Lista futura';
  else if (listStatus === 'archived') reason = 'Lista archivada';
  else if (listStatus === 'unconfirmed') reason = 'Vigencia de lista no confirmada';
  else if (listStatus === 'incomplete') reason = 'Lista incompleta o con zona horaria sin confirmar';
  else if (classification === 'incomplete') {
    if (offer?.promotion && offer?.promotionValidityState !== 'confirmed') reason = 'Promoción sin vigencia confirmada';
    else if (!offer?.finalPrice?.amount) reason = 'Precio final no disponible';
    else reason = 'Datos comerciales incompletos o contradictorios';
  } else if (offer?.promotionValidityState === 'confirmed' && today < offer.promotionValidFrom) {
    reason = 'Promoción futura';
  } else if (offer?.promotionValidityState === 'confirmed' && today > offer.promotionValidTo) {
    reason = 'Promoción vencida';
  }

  return {
    listStatus,
    classification,
    isCurrent: classification === 'available',
    commercialComplete: classification !== 'incomplete',
    reason: reason || 'Vigente',
    presentationKey: normalizePresentation(offer?.presentation),
    currency: typeof offer?.currency === 'string' ? offer.currency : ''
  };
};
const decimal = (value) => {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) return null;
  try { return new Big(value); } catch { return null; }
};

const compareAmounts = (left, right) => {
  const a = decimal(left);
  const b = decimal(right);
  return a && b ? a.cmp(b) : null;
};

/**
 * Evaluate only offers returned for one exact barcode. A name search is never
 * sufficient evidence to merge products or recommend a purchase price.
 */
export const compareSupplierBarcodeOffers = ({ rows = [], barcode, today, timeZone, complete = true } = {}) => {
  const exactBarcode = typeof barcode === 'string' ? barcode : '';
  const assessments = rows.map((row) => ({
    ...row,
    assessment: offerValidity({ offer: row.offer, list: row.list, today, timeZone })
  }));
  const identityIsExact = /^\d+$/.test(exactBarcode)
    && assessments.every(({ offer }) => offer?.barcode === exactBarcode && offer?.barcodeState === 'valid');

  const comparable = new Map();
  const separate = [];
  for (const row of assessments) {
    const { presentationKey, currency } = row.assessment;
    if (!identityIsExact || !presentationKey || !/^[A-Z]{3}$/.test(currency)) {
      separate.push({ ...row, separateReason: !identityIsExact
        ? 'Código ausente o sin verificar; no se compara.'
        : !presentationKey ? 'Presentación sin confirmar; no se compara.' : 'Moneda sin confirmar; no se compara.' });
      continue;
    }
    const key = JSON.stringify([presentationKey, currency]);
    if (!comparable.has(key)) comparable.set(key, []);
    comparable.get(key).push(row);
  }

  const groups = [...comparable.values()].map((offers) => {
    const current = offers.filter((row) => row.assessment.isCurrent && decimal(row.offer?.finalPrice?.amount));
    const uncertainCurrent = offers.some((row) => row.assessment.listStatus === 'current'
      && row.assessment.classification === 'incomplete');
    let bestOffers = [];
    let savings = null;
    let savingsPercent = null;
    let recommendation = null;

    if (complete && !uncertainCurrent && current.length) {
      let lowest = current[0].offer.finalPrice.amount;
      let highest = lowest;
      for (const row of current.slice(1)) {
        if (compareAmounts(row.offer.finalPrice.amount, lowest) < 0) lowest = row.offer.finalPrice.amount;
        if (compareAmounts(row.offer.finalPrice.amount, highest) > 0) highest = row.offer.finalPrice.amount;
      }
      bestOffers = current.filter((row) => compareAmounts(row.offer.finalPrice.amount, lowest) === 0);
      const difference = new Big(highest).minus(lowest);
      savings = difference.toString();
      savingsPercent = new Big(highest).eq(0) ? '0' : difference.div(highest).times(100).toFixed(1);
      recommendation = bestOffers.length > 1 ? 'Empate en el mejor precio vigente' : 'Mejor precio vigente acreditado';
    }

    return {
      key: `${offers[0].assessment.presentationKey}:${offers[0].assessment.currency}`,
      presentation: offers[0].offer.presentation,
      currency: offers[0].assessment.currency,
      offers,
      currentCount: current.length,
      bestOffers,
      savings,
      savingsPercent,
      recommendation,
      blockedReason: !complete ? 'Hay más ofertas por revisar; se oculta la recomendación hasta completar la consulta.'
        : uncertainCurrent ? 'Una oferta vigente tiene datos comerciales incompletos; no se puede asegurar el mejor precio.'
          : current.length === 0 ? 'No hay ofertas vigentes y completas para comparar.' : ''
    };
  });

  const presentations = new Set(assessments.map((row) => row.assessment.presentationKey).filter(Boolean));
  const currencies = new Set(assessments.map((row) => row.assessment.currency).filter(Boolean));
  return {
    barcode: exactBarcode,
    identityIsExact,
    complete,
    groups,
    separate,
    warnings: [
      ...(!identityIsExact && assessments.length ? ['Los códigos no están acreditados de forma idéntica; no se recomienda un ganador.'] : []),
      ...(presentations.size > 1 ? ['El mismo código aparece con presentaciones distintas. Revisa cada oferta por separado.'] : []),
      ...(currencies.size > 1 ? ['Hay monedas distintas. No se convierten ni se comparan entre sí.'] : [])
    ]
  };
};

export const assessSupplierOffer = offerRow => offerValidity(offerRow);

const hasReliableRecordedPrice = ({ offer, list }, barcode) => {
  const finalPrice = offer?.finalPrice;
  if (offer?.barcode !== barcode || offer?.barcodeState !== 'valid' || offer?.quality !== 'valid'
    || offer?.conflictState !== 'none' || !offer?.presentation || !/^[A-Z]{3}$/.test(offer?.currency || '')
    || offer.currency !== list?.currency || !decimal(finalPrice?.amount)
    || !['valid', 'zero'].includes(finalPrice?.state)) return false;
  if ((offer.promotion || offer.promotionPeriod || offer.promotionValidFrom || offer.promotionValidTo)
    && (offer.promotionValidityState !== 'confirmed'
      || (offer.promotionValidFrom && !/^\d{4}-\d{2}-\d{2}$/.test(offer.promotionValidFrom))
      || (offer.promotionValidTo && !/^\d{4}-\d{2}-\d{2}$/.test(offer.promotionValidTo)))) return false;
  return true;
};

/** Compare one current offer with the newest archived version of that exact
 * product from the same provider. Historical rows are informational only. */
export const compareSupplierOfferHistory = ({ currentRow, historicalLists = [] } = {}) => {
  const current = currentRow?.offer && currentRow?.list && currentRow?.supplier ? currentRow : null;
  const barcode = current?.offer?.barcode || '';
  if (!current || current.list.status !== 'published' || !current.assessment?.isCurrent
    || current.offer.barcodeState !== 'valid' || !hasReliableRecordedPrice(current, barcode)) {
    return { state: 'not-comparable', comparison: null };
  }
  const currentPresentation = normalizePresentation(current.offer.presentation);
  const candidates = historicalLists.filter((entry) => entry?.list?.status === 'archived'
    && entry.supplier?.id === current.supplier.id && !entry.ambiguous && entry.rows?.length === 1)
    .map((entry) => ({ ...entry, offer: entry.rows[0] }))
    .filter((entry) => hasReliableRecordedPrice(entry, barcode)
      && normalizePresentation(entry.offer.presentation) === currentPresentation
      && entry.offer.currency === current.offer.currency)
    .sort((left, right) => String(right.list.importedAt || '').localeCompare(String(left.list.importedAt || '')));
  const previous = candidates[0];
  if (!previous) return { state: historicalLists.length ? 'no-comparable-version' : 'no-history', comparison: null };
  const currentAmount = new Big(current.offer.finalPrice.amount);
  const previousAmount = new Big(previous.offer.finalPrice.amount);
  const delta = currentAmount.minus(previousAmount);
  return {
    state: 'comparable',
    comparison: {
      list: previous.list,
      supplier: previous.supplier,
      previousAmount: previousAmount.toString(),
      currentAmount: currentAmount.toString(),
      change: delta.toString(),
      changePercent: previousAmount.eq(0) ? null : delta.div(previousAmount).times(100).toFixed(1),
      currency: current.offer.currency,
      presentation: current.offer.presentation
    }
  };
};
