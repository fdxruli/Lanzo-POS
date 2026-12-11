import { useActiveOrders } from '../../hooks/pos/useActiveOrders';
import { useAppStore } from '../../store/useAppStore';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { createEcommerceConversionPatch } from './ecommercePosCheckoutConversion';

export const hashText = (value) => {
  const text = String(value || '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
};

export const getEcommerceClaimIdentity = (order = {}) => {
  if (!order.ecommerceClaimToken) return null;
  return `claim-${hashText(`${order.ecommerceOrderId}:${order.ecommerceClaimToken}`)}`;
};

export const getEcommerceActorIdentity = (state = useAppStore.getState()) => {
  const runtimeActor = actorRuntimeController.getState?.();
  if (runtimeActor?.status === 'granted' && runtimeActor.actorKey) return runtimeActor.actorKey;
  const staff = state.currentStaffUser || {};
  const admin = state.currentAdminUser || {};
  const actorId = staff.id || staff.staff_user_id || staff.user_id || staff.username
    || (state.currentDeviceRole === 'admin' ? admin.id : null)
    || 'device';
  return `${state.currentDeviceRole || 'none'}:${actorId}`;
};

export const updateEcommerceConversionState = (orderId, status, values = {}) => {
  const activeOrders = useActiveOrders.getState();
  const order = activeOrders.activeOrders.get(orderId);
  if (!order || order.origin !== 'ecommerce') return null;

  const patch = createEcommerceConversionPatch(status, values);
  const expectedAttemptId = values.ecommerceConversionAttemptId
    || values.ecommerceCheckoutLockAttemptId
    || values.ecommerceCanonicalCheckoutAttemptId
    || order.ecommerceConversionAttemptId
    || null;
  const expectedActorIdentity = values.ecommerceConversionActorIdentity
    || values.ecommerceCheckoutLockActorIdentity
    || order.ecommerceConversionActorIdentity
    || null;

  if (order.isLockedForCheckout === true
    && (!expectedAttemptId
      || expectedAttemptId !== order.ecommerceConversionAttemptId
      || !expectedActorIdentity
      || expectedActorIdentity !== order.ecommerceConversionActorIdentity
      || expectedActorIdentity !== getEcommerceActorIdentity())) {
    return null;
  }

  let updated;
  if (typeof activeOrders.updateEcommerceCheckoutState === 'function') {
    updated = activeOrders.updateEcommerceCheckoutState(orderId, patch, {
      expectedAttemptId,
      expectedActorIdentity
    });
  } else if (typeof activeOrders.updateOrder === 'function') {
    activeOrders.updateOrder(orderId, patch);
    updated = useActiveOrders.getState().activeOrders.get(orderId);
  } else {
    return null;
  }
  if (!updated) return null;

  // Keep the operational conversion state beside the durable checkout row.
  // Economic fields are excluded from this patch and remain owned by FIN01.
  void import('./ecommercePosConversionService')
    .then(({ persistEcommerceCheckoutMetadata }) => persistEcommerceCheckoutMetadata(orderId, expectedAttemptId))
    .catch((error) => {
      console.warn('[Ecommerce checkout] No se pudo persistir el estado operativo del intento:', error?.name || error?.code || 'LOCAL_PERSISTENCE_FAILED');
    });

  return useActiveOrders.getState().activeOrders.get(orderId) || updated;
};
