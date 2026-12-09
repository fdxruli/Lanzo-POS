// FAR-COST-AUTHORITY-01: cost evidence is separate from operational lot valuation.
export const FAR_COST_REQUEST = 'farCostRequestV1';
export const FAR_COST_AUTHORITY = 'farCostAuthorityV1';

const numericCost = (value) => {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};
const unknown = () => ({ state: 'unknown', unitCost: null });

export const makePharmacyCostRequest = (value, { reason = '', documentReference = '' } = {}) => {
  const cost = numericCost(value);
  if (value === '' || value === null || value === undefined) return { state: 'unknown' };
  if (cost > 0) return { state: 'positive' };
  if (cost === 0) return { state: 'zero_confirmed', reason: reason.trim(), documentReference: documentReference.trim() };
  throw new Error('PHARMACY_COST_EVIDENCE_INVALID');
};

// Accept legacy requests without upgrading an ambiguous zero into evidence.
export const resolvePharmacyReceiptCost = ({ unitCost, metadata = {}, supplier }) => {
  const cost = numericCost(unitCost);
  const request = metadata[FAR_COST_REQUEST];
  if (request === undefined) return cost > 0 ? { state: 'positive', unitCost: cost } : unknown();
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('PHARMACY_COST_EVIDENCE_INVALID');
  if (request.state === 'unknown' && unitCost === null) return unknown();
  if (request.state === 'positive' && cost > 0) return { state: 'positive', unitCost: cost };
  const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
  const referenceValue = metadata.pharmacyReceipt?.documentReference ?? request.documentReference;
  const documentReference = typeof referenceValue === 'string' ? referenceValue.trim() : '';
  if (request.state === 'zero_confirmed' && cost === 0 && reason && reason.length <= 500
      && documentReference && String(supplier || '').trim()) {
    return { state: 'zero_confirmed', unitCost: 0, reason, documentReference };
  }
  throw new Error('PHARMACY_COST_EVIDENCE_INVALID');
};

// A legacy positive lot snapshot remains usable. A legacy zero or catalog
// fallback without explicit evidence is not a confirmed free acquisition.
export const readPharmacyLotCost = (batch = {}) => {
  const cost = numericCost(batch.cost);
  const evidence = batch.metadata?.[FAR_COST_AUTHORITY];
  if (evidence === undefined) {
    if (batch.costSource === 'far_cost_unknown' || batch.costSource === 'far_cost_zero_confirmed') return null;
    return cost > 0 ? cost : null;
  }
  if (!evidence || evidence.unitCost !== cost) return null;
  if (evidence.state === 'positive' && cost > 0) return cost;
  if (evidence.state === 'zero_confirmed' && cost === 0) return 0;
  return null;
};

export const derivePharmacyLotAuthority = (previousBatch, receipt) => {
  const withHistory = (evidence) => ({ ...evidence, hasAcquisitionHistory: true });
  if (receipt.state === 'unknown') return withHistory(unknown());
  const previous = previousBatch?.metadata?.[FAR_COST_AUTHORITY];
  // A new identity is not a previously consumed physical lot.
  if (!previousBatch || (Number(previousBatch.stock || 0) <= 0 && previous?.hasAcquisitionHistory === false)) {
    return withHistory(receipt);
  }
  const previousCost = readPharmacyLotCost(previousBatch);
  return previous && !previous.legacyLotSnapshot && previousCost !== null && previousCost === receipt.unitCost
    ? withHistory(receipt) : withHistory(unknown());
};

// A committed Cloud line is not the prior draft. The reserved server marker
// contains the actual allocation costs, including an explicit null or zero.
export const projectCloudPharmacyCostAuthority = (item = {}, previous = {}, confirmedLine = false) => {
  const evidence = item.metadata?.farCostLineAuthorityV1;
  if (evidence !== undefined) {
    const total = numericCost(evidence?.inventoryCostTotal);
    return {
      automaticPharmacyBatch: true,
      cloudPharmacyCostAuthorityV1: true,
      inventoryCostTotal: total,
      batchesUsed: Array.isArray(evidence?.batchesUsed) ? evidence.batchesUsed : [],
      cost: total === null ? null : numericCost(item.unit_cost),
      costCapturedAtSale: total !== null
    };
  }
  const previousPharmacy = previous?.automaticPharmacyBatch === true || Object.hasOwn(previous || {}, 'inventoryCostTotal');
  // Old or permission-redacted receipts cannot certify a draft's exact COGS.
  if (previousPharmacy && (!confirmedLine || Object.hasOwn(item, 'unit_cost') || Object.hasOwn(item, 'metadata'))) {
    return { inventoryCostTotal: null, costCapturedAtSale: false, batchesUsed: [], cost: null };
  }
  return {};
};
