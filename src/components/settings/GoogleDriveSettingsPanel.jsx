import { useCallback, useEffect, useRef, useState } from 'react';

const isBrowserOnline = () => (
  typeof navigator === 'undefined' || navigator.onLine !== false
);

export default function GoogleDriveSettingsPanel(props) {
  const [isOnline, setIsOnline] = useState(isBrowserOnline);
  const [SettingsComponent, setSettingsComponent] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const loadPromiseRef = useRef(null);

  const loadSettings = useCallback(() => {
    if (!isBrowserOnline() || SettingsComponent || loadPromiseRef.current) return;

    setLoading(true);
    loadPromiseRef.current = import('./GoogleDriveOAuthSettings')
      .then(({ default: Component }) => {
        setSettingsComponent(() => Component);
        setLoadFailed(false);
      })
      .catch(() => setLoadFailed(true))
      .finally(() => {
        loadPromiseRef.current = null;
        setLoading(false);
      });
  }, [SettingsComponent]);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      loadSettings();
    };
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    if (isBrowserOnline()) loadSettings();

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [loadSettings]);

  // Keep an already mounted OAuth flow alive across an offline transition so
  // a late callback remains subject to GoogleDriveSettings' actor guards.
  if (SettingsComponent) return <SettingsComponent {...props} />;

  if (!isOnline) {
    return (
      <div className="backup-settings-notice" role="status">
        <strong>Google Drive requiere conexión a internet.</strong>
        <p>Las copias locales cifradas siguen disponibles en este dispositivo.</p>
      </div>
    );
  }

  if (loadFailed) {
    return (
      <div className="backup-settings-notice" role="status">
        <strong>No se pudo cargar la conexión de Google Drive.</strong>
        <button type="button" onClick={loadSettings}>Reintentar</button>
      </div>
    );
  }

  return (
    <div className="backup-settings-notice" role="status" aria-live="polite">
      {loading ? 'Cargando conexión de Google Drive…' : 'Preparando conexión de Google Drive…'}
    </div>
  );
}
