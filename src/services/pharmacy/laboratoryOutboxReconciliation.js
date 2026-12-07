import { db, STORES } from '../db/dexie';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { syncOutboxService } from '../sync/syncOutboxService';
import { OUTBOX_STATUS, SYNC_OPERATIONS } from '../sync/syncConstants';
import { generateIdempotencyKey } from '../sync/idempotency';
import { productCloudRepository } from '../products/productCloudRepository';
import { productToCloudPayload } from '../products/productMapper';
import { checkCompleteProductPayload } from '../products/productRecoveryIdentity';
import { laboratoryRepository } from './laboratoryRepository';
import { notifyProductsChanged } from '../products/productEvents';

const RECONCILIATION_GRACE_MS = 60_000;
const now = () => Date.now();
const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const operationAgeMs = (operation) => {
  const timestamp = Date.parse(operation.claimedAt || operation.createdAt || operation.updatedAt || '');
  return Number.isFinite(timestamp) ? Math.max(0, now() - timestamp) : 0;
};

const compareCurrentCloudProduct = (localProduct, cloudProduct) => {
  const cloudLaboratoryId = cloudProduct.laboratory_id ?? null;
  const cloudLaboratoryName = cloudProduct.laboratory ?? null;
  const localAtCloudIdentity = {
    ...localProduct,
    laboratoryId: cloudLaboratoryId,
    laboratory_id: cloudLaboratoryId,
    laboratory: cloudLaboratoryName
  };
  return checkCompleteProductPayload(localAtCloudIdentity, cloudProduct);
};

const buildCanonicalPayload = (operation, localProduct, laboratory, cloudProduct) => {
  const product = productToCloudPayload({
    ...localProduct,
    laboratoryId: laboratory.id,
    laboratory_id: laboratory.id,
    laboratory: laboratory.name
  });
  product.laboratory_id = laboratory.id;
  product.laboratory = laboratory.name;
  const serverVersion = number(cloudProduct?.server_version ?? cloudProduct?.serverVersion);
  return {
    ...operation.payload,
    product,
    expectedVersion: serverVersion && serverVersion > 0 ? serverVersion : null
  };
};

export const laboratoryOutboxReconciliation = {
  async reconcile({ licenseKey } = {}) {
    if (!licenseKey) return { reconciled: 0, pending: 0, diagnostics: [] };
    const conflicts = await syncOutboxService.listLaboratoryRemapConflicts({ licenseKey });
    let reconciled = 0;
    const diagnostics = [];

    for (const operation of conflicts) {
      const idempotencyKey = operation.idempotencyKey || operation.id;
      const laboratoryId = operation.conflictPayload?.canonicalLaboratoryId;
      if (!operation.entityId || !idempotencyKey || !laboratoryId
        || ![SYNC_OPERATIONS.UPSERT, SYNC_OPERATIONS.CREATE, SYNC_OPERATIONS.UPDATE].includes(operation.operation)
        || operationAgeMs(operation) < RECONCILIATION_GRACE_MS) {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_WAITING' });
        continue;
      }

      const actorHandle = actorRuntimeController.capture('products');
      let inspection;
      try {
        inspection = await productCloudRepository.inspectProductIdempotency({
          licenseKey, productId: operation.entityId, idempotencyKey, actorHandle
        });
      } catch (error) {
        diagnostics.push({ entityId: operation.entityId,
          code: error?.code || 'PHARMACY_LABORATORY_RECONCILIATION_CLOUD_UNAVAILABLE' });
        continue;
      }
      actorHandle.assertCurrent('products');
      if (inspection?.success !== true) {
        diagnostics.push({ entityId: operation.entityId,
          code: inspection?.code || 'PHARMACY_LABORATORY_RECONCILIATION_CLOUD_UNAVAILABLE' });
        continue;
      }

      const receipt = inspection.operation || null;
      if (receipt?.status === 'processing') {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_CLOUD_PROCESSING' });
        continue;
      }
      if (receipt && (receipt.idempotency_key !== idempotencyKey
        || receipt.entity_type !== 'product' || receipt.entity_id !== operation.entityId)) {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_RECEIPT_MISMATCH' });
        continue;
      }

      const cloudProduct = inspection.product || null;
      const localProduct = await db.table(STORES.MENU).get(operation.entityId);
      if (!localProduct || localProduct.deletionPending || localProduct.deletedAt
        || (localProduct.localMutationId !== idempotencyKey
          && localProduct.pendingOperationId !== operation.id
          && localProduct.pendingOperationId !== idempotencyKey)) {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_LOCAL_STATE_CHANGED' });
        continue;
      }

      let laboratory;
      try {
        laboratory = await laboratoryRepository.getById(laboratoryId);
      } catch {
        laboratory = null;
      }
      if (!laboratory?.id || laboratory.id !== laboratoryId
        || laboratory.syncStatus !== 'synced' || !laboratory.serverVersion) {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_DEPENDENCY_UNCONFIRMED' });
        continue;
      }

      if (!cloudProduct) {
        const expectedVersion = number(operation.payload?.expectedVersion ?? operation.payload?.expected_version);
        const isCreate = operation.operation === SYNC_OPERATIONS.CREATE && expectedVersion === null;
        const receiptFailed = receipt?.status === 'failed'
          || (receipt?.status === 'completed' && receipt.response_success === false);
        if (!isCreate || receipt && !receiptFailed) {
          diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_CLOUD_PRODUCT_MISSING' });
          continue;
        }
        const key = generateIdempotencyKey({ entityType: operation.entityType, operation: operation.operation,
          entityId: operation.entityId, prefix: 'pharmacy-lab-reconciled' });
        try {
          await syncOutboxService.requeueLaboratoryRemapProductOperation(operation.id, {
            licenseKey, expectedIdempotencyKey: idempotencyKey, idempotencyKey: key,
            payload: buildCanonicalPayload(operation, localProduct, laboratory, null),
            localLaboratoryId: laboratory.id, localLaboratoryName: laboratory.name,
            terminalStatus: OUTBOX_STATUS.CANCELLED_BEFORE_DISPATCH,
            reconciliation: { reason: 'receipt_absent_product_absent', canonicalLaboratoryId: laboratory.id }
          });
          reconciled += 1;
        } catch (error) {
          diagnostics.push({ entityId: operation.entityId,
            code: error?.code || 'PHARMACY_LABORATORY_RECONCILIATION_LOCAL_WRITE_FAILED' });
        }
        continue;
      }

      if (cloudProduct.id !== operation.entityId || cloudProduct.deleted_at
        || !compareCurrentCloudProduct(localProduct, cloudProduct)) {
        diagnostics.push({ entityId: operation.entityId, code: 'PHARMACY_LABORATORY_RECONCILIATION_CLOUD_PRODUCT_DIVERGED' });
        continue;
      }

      if (cloudProduct.laboratory_id === laboratory.id) {
        try {
          await syncOutboxService.confirmLaboratoryRemapProductSynced(operation.id, {
            licenseKey, cloudProduct, localLaboratoryId: laboratory.id, localLaboratoryName: laboratory.name
          });
          reconciled += 1;
        } catch (error) {
          diagnostics.push({ entityId: operation.entityId,
            code: error?.code || 'PHARMACY_LABORATORY_RECONCILIATION_LOCAL_WRITE_FAILED' });
        }
        continue;
      }

      const key = generateIdempotencyKey({ entityType: operation.entityType, operation: operation.operation,
        entityId: operation.entityId, prefix: 'pharmacy-lab-reconciled' });
      try {
        await syncOutboxService.requeueLaboratoryRemapProductOperation(operation.id, {
          licenseKey, expectedIdempotencyKey: idempotencyKey, idempotencyKey: key,
          payload: buildCanonicalPayload(operation, localProduct, laboratory, cloudProduct),
          cloudProduct, localLaboratoryId: laboratory.id, localLaboratoryName: laboratory.name,
          terminalStatus: OUTBOX_STATUS.SYNCED,
          reconciliation: {
            reason: receipt?.response_success === true ? 'idempotency_receipt_confirmed' : 'current_cloud_state_matches_intent',
            canonicalLaboratoryId: laboratory.id,
            previousCloudLaboratoryId: cloudProduct.laboratory_id || null,
            cloudServerVersion: number(cloudProduct.server_version ?? cloudProduct.serverVersion)
          }
        });
        reconciled += 1;
      } catch (error) {
        diagnostics.push({ entityId: operation.entityId,
          code: error?.code || 'PHARMACY_LABORATORY_RECONCILIATION_LOCAL_WRITE_FAILED' });
      }
    }

    if (reconciled) notifyProductsChanged({ source: 'laboratoryOutboxReconciliation', reconciled });
    return { reconciled, pending: Math.max(0, conflicts.length - reconciled), diagnostics };
  }
};

export default laboratoryOutboxReconciliation;
