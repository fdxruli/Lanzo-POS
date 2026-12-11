import { lazy } from 'react';
import Logger from '../services/Logger';
import { isRecoverableAdminStartupError } from './adminStartupRecovery';
import {
  prepareAdminLazyRoute,
  recoverAdminLazyRoute,
} from './adminLazyRouteRecovery';

function EmptyOptionalAdminModule() {
  return null;
}

const EMPTY_OPTIONAL_MODULE = { default: EmptyOptionalAdminModule };

const isBrowserOffline = () => globalThis.navigator?.onLine === false;

const warnUnavailableOffline = (surfaceName) => {
  Logger.warn(`[${surfaceName}] No disponible temporalmente sin conexión; Lanzo continúa en modo Local.`);
};

/**
 * Lazy-loads an optional admin surface without letting a stale or unavailable
 * asset take down the Local shell. Optional resource failures degrade to an
 * empty surface; required routes continue through their normal error boundary.
 */
export function createOptionalAdminLazy(importer, {
  surfaceName = 'Optional admin surface',
  onAvailabilityChange
} = {}) {
  const reportAvailability = (availability) => {
    try {
      onAvailabilityChange?.(availability);
    } catch {
      // Optional surface reporting must never affect application startup.
    }
  };

  const unavailableModule = () => {
    reportAvailability('unavailable');
    return EMPTY_OPTIONAL_MODULE;
  };

  return lazy(async () => {
    // Let React commit the Suspense fallback before notifying shell subscribers.
    await Promise.resolve();
    reportAvailability('loading');

    try {
      await prepareAdminLazyRoute();
    } catch {
      // The optional surface may still load even if the SW update check fails.
      Logger.warn(`[${surfaceName}] No se pudo comprobar si hay una versión nueva.`);
    }

    try {
      const module = await importer();
      reportAvailability('available');
      return module;
    } catch (error) {
      if (!isRecoverableAdminStartupError(error)) throw error;

      if (isBrowserOffline()) {
        warnUnavailableOffline(surfaceName);
        return unavailableModule();
      }

      let recoveryResult;
      try {
        recoveryResult = await recoverAdminLazyRoute({ error });
      } catch {
        Logger.warn(`[${surfaceName}] Falló la recuperación de un recurso opcional.`);
        return unavailableModule();
      }

      if (recoveryResult?.status === 'reloading') {
        return new Promise(() => {});
      }

      if (recoveryResult?.status === 'offline' || isBrowserOffline()) {
        warnUnavailableOffline(surfaceName);
        return unavailableModule();
      }

      Logger.warn(`[${surfaceName}] No se pudo recuperar el recurso opcional.`);
      return unavailableModule();
    }
  });
}
