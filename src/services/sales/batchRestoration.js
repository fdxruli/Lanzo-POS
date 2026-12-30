import { readPharmacyLotCost } from '../inventory/pharmacyCostAuthority';

export const collectBatchRestorations = (items = []) => {
  const restorations = new Map();

  for (const item of items) {
    if (!Array.isArray(item?.batchesUsed)) continue;

    for (const batchUsage of item.batchesUsed) {
      if (!batchUsage?.batchId) continue;

      const quantity = Number(batchUsage.quantity || 0);
      const hasHistoricalCost = batchUsage.cost !== null &&
        batchUsage.cost !== undefined &&
        batchUsage.cost !== '';
      const historicalCost = Number(batchUsage.cost);
      const current = restorations.get(batchUsage.batchId) || {
        quantity: 0,
        historicalValue: 0,
        quantityWithoutHistoricalCost: 0
      };

      if (item.automaticPharmacyBatch === true || Object.hasOwn(item, 'inventoryCostTotal')) {
        (current.pharmacyCostEvidence ||= []).push({ quantity, cost: hasHistoricalCost ? historicalCost : null, source: batchUsage.costSource });
      }
      current.quantity += quantity;
      if (hasHistoricalCost && Number.isFinite(historicalCost)) {
        current.historicalValue += quantity * historicalCost;
      } else {
        current.quantityWithoutHistoricalCost += quantity;
      }

      restorations.set(batchUsage.batchId, current);
    }
  }

  return restorations;
};

export const restoreBatchStock = ({ batch, restoration, normalizeStock, updatedAt }) => {
  const currentCost = Number(batch.cost);
  const fallbackValue = Number.isFinite(currentCost)
    ? restoration.quantityWithoutHistoricalCost * currentCost
    : 0;
  const restorationValue = restoration.historicalValue + fallbackValue;
  const newStock = normalizeStock(Number(batch.stock || 0) + restoration.quantity);

  const authority = batch.metadata?.farCostAuthorityV1;
  const evidence = restoration.pharmacyCostEvidence || [];
  const complete = evidence.length > 0 && evidence.reduce((sum, entry) => sum + entry.quantity, 0) === restoration.quantity
    && evidence.every((entry) => entry.cost !== null && entry.cost === readPharmacyLotCost(batch)
      && (entry.cost > 0 || entry.source === 'far_cost_zero_confirmed'));
  const invalidate = (authority || evidence.length > 0) && !complete;
  return {
    updatedBatch: {
      ...batch,
      ...(invalidate ? {
        costSource: 'far_cost_unknown',
        metadata: { ...batch.metadata, farCostAuthorityV1: { state: 'unknown', unitCost: null, hasAcquisitionHistory: true } }
      } : {}),
      stock: newStock,
      isActive: newStock > 0,
      updatedAt
    },
    restorationValue,
    newStock
  };
};
