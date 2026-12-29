import {
  ACTOR_RUNTIME_ERROR_CODES,
  isActorRuntimeError
} from './actorRuntimeController';
import { classifyActorAuthorityError } from './actorAuthorityErrors';

const errorCodeOf = (error) => [error?.code, error?.message, error?.details]
  .filter((value) => typeof value === 'string').join(' ').toUpperCase();

export const classifySettingsAuthorityLoss = (error) => {
  const code = errorCodeOf(error);
  if (code.includes('LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED') || code.includes('PHARMACY_PRO_CLOUD_REQUIRED')) return 'license';

  const classification = classifyActorAuthorityError(error);
  if (classification?.kind === 'permission_denied') return 'permission';
  if (classification?.kind === 'session_required' || classification?.kind === 'device_auth'
    || classification?.kind === 'foreign_tab' || classification?.kind === 'logout') return 'session';
  if (classification) return 'context';

  if (isActorRuntimeError(error) || Object.values(ACTOR_RUNTIME_ERROR_CODES).some((value) => code.includes(value))) {
    return code.includes(ACTOR_RUNTIME_ERROR_CODES.PERMISSION_DENIED) ? 'permission'
      : code.includes(ACTOR_RUNTIME_ERROR_CODES.SESSION_REQUIRED) ? 'session' : 'context';
  }
  return null;
};
