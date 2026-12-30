import { recoverySurface } from '../../pwa/bootSurface';
import { RefreshCw } from 'lucide-react';
import './SingleInstanceBlockedScreen.css';

export default function SingleInstanceBlockedScreen({
  onRetry = () => window.location.reload(),
}) {
  return (
    <main
      className="single-instance-screen"
      aria-labelledby="single-instance-title"
      aria-describedby="single-instance-description"
    >
      <div className="single-instance-screen__layout">
        <header className="single-instance-screen__brand">
          <div className="single-instance-screen__brand-lockup">
            <img src="/logIcon.svg" alt="" aria-hidden="true" />
            <strong>Lanzo POS</strong>
          </div>
        </header>

        <section className="single-instance-screen__content">
          <div
            className="single-instance-screen__hero"
            role="status"
            aria-labelledby="single-instance-title"
            aria-describedby="single-instance-description"
          >
            <h1 id="single-instance-title">Aplicación ya abierta</h1>
            <p id="single-instance-description">
              Para proteger las operaciones, Lanzo POS requiere confirmar una sola estación
              operativa dentro de este navegador. Esta ventana todavía no puede confirmar
              el acceso exclusivo necesario para continuar.
            </p>
          </div>

          <svg
            className="single-instance-screen__station"
            viewBox="0 0 420 300"
            aria-hidden="true"
            focusable="false"
          >
            <rect className="single-instance-screen__station-screen" x="73" y="24" width="274" height="177" rx="4" />
            <path className="single-instance-screen__station-seam" d="M73 61h274" />
            <path className="single-instance-screen__station-frame" d="M190 201v30m40-30v30m-65 0h90" />
            <path className="single-instance-screen__station-drawer" d="M44 231h332v48H44z" />
            <path className="single-instance-screen__station-seam" d="M44 249h332" />
            <path className="single-instance-screen__station-handle" d="M181 263h58" />
          </svg>

          <div className="single-instance-screen__recovery">
            <h2>Antes de reintentar</h2>
            <p>
              Cierra Lanzo POS en las demás pestañas o ventanas del navegador y en la
              aplicación instalada (PWA), si la usas. Luego vuelve a esta ventana y pulsa
              Reintentar acceso.
            </p>
          </div>

          <button
            type="button"
            className="ui-button ui-button--primary single-instance-screen__action"
            ref={recoverySurface} onClick={onRetry}
          >
            <RefreshCw size={18} strokeWidth={1.8} aria-hidden="true" />
            Reintentar acceso
          </button>

          <p className="single-instance-screen__note">
            El reintento recarga esta ventana; no cierra las demás ni elimina datos.
          </p>
        </section>
      </div>
    </main>
  );
}
