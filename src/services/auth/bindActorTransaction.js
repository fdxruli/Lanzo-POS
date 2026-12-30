import { actorRuntimeController } from './actorRuntimeController';
import { localTenantAccessController } from '../tenant/localTenantPolicy';

export const bindActorTransaction = (transaction, actorHandle) => {
  if (!actorHandle) return;
  actorHandle.assertCurrent();
  const abortIfStale = () => {
    try {
      actorHandle.assertCurrent();
    } catch {
      if (transaction.active) transaction.abort();
    }
  };
  const unsubscribeActor = actorRuntimeController.subscribe(abortIfStale);
  const unsubscribeTenant = localTenantAccessController.subscribe(abortIfStale);
  const unsubscribe = () => {
    unsubscribeActor();
    unsubscribeTenant();
  };
  transaction.on('complete', unsubscribe);
  transaction.on('abort', unsubscribe);
  transaction.on('error', unsubscribe);
};
