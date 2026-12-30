import { isActorSnapshotCurrent } from '../auth/actorAccessPolicy';

export const canStartTenantRuntimeTrace = (actor) => (
  actor?.actorType === 'admin' && isActorSnapshotCurrent(actor)
);
