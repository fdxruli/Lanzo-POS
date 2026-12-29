import { recoverySurface } from '../../pwa/bootSurface';

export default function StartupRecoveryLink() {
  return (
    <a ref={recoverySurface} href="/conoce-lanzo/recuperacion" target="_blank" rel="noopener">
      Abrir centro de recuperación
    </a>
  );
}
