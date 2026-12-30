import { registerAdminUpdateBlocker } from '../pwa/adminUpdateSafety';
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { useBlocker } from 'react-router-dom';
import { showMessageModal } from '../services/utils';

const DEFAULT_MESSAGE = 'Hay una operación en curso. Si sales ahora, los datos no guardados se perderán. ¿Seguro que quieres salir?';

export function useNavigationGuard({
  enabled,
  message = DEFAULT_MESSAGE,
  title = '¿Salir?',
  confirmButtonText = 'Sí, salir',
  cancelButtonText = 'Continuar editando',
  onDiscard
}) {
  const skipNextNavigationRef = useRef(false);
  const promptOpenRef = useRef(false);
  const enabledRef = useRef(enabled);

  useLayoutEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  const shouldBlockNavigation = useCallback(({ currentLocation, nextLocation }) => (
    enabledRef.current
    && !skipNextNavigationRef.current
    && (
      currentLocation.pathname !== nextLocation.pathname
      || currentLocation.search !== nextLocation.search
      || currentLocation.hash !== nextLocation.hash
    )
  ), []);
  const blocker = useBlocker(shouldBlockNavigation);

  useEffect(() => {
    if (!enabled) return undefined;

    const handleBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };

    const release = registerAdminUpdateBlocker('Guarda o descarta los cambios que estás editando antes de actualizar.');
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => { release(); window.removeEventListener('beforeunload', handleBeforeUnload); };
  }, [enabled]);

  useEffect(() => {
    if (blocker.state === 'unblocked') {
      promptOpenRef.current = false;
    }
  }, [blocker.state]);

  useEffect(() => {
    if (blocker.state !== 'blocked' || promptOpenRef.current) return;

    promptOpenRef.current = true;

    showMessageModal(
      message,
      () => {
        onDiscard?.();
        blocker.proceed();
      },
      {
        type: 'warning',
        title,
        confirmButtonText,
        cancelButtonText,
        showCancel: true,
        isDismissible: false,
        onCancel: () => {
          promptOpenRef.current = false;
          blocker.reset();
        }
      }
    );
  }, [
    blocker,
    cancelButtonText,
    confirmButtonText,
    message,
    onDiscard,
    title
  ]);

  const runWithoutBlocking = useCallback((action) => {
    skipNextNavigationRef.current = true;
    try {
      action();
    } finally {
      queueMicrotask(() => {
        skipNextNavigationRef.current = false;
      });
    }
  }, []);

  return { runWithoutBlocking };
}
