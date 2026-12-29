import { protectedSurface } from '../pwa/bootSurface';
import { ArrowLeft, Home } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import NotFoundBarcode from '../components/common/NotFoundBarcode';
import './NotFoundPage.css';

const hasSafeInAppHistory = () => {
  if (typeof window === 'undefined') return false;

  const historyIndex = window.history.state?.idx;
  return Number.isInteger(historyIndex) && historyIndex > 0;
};

function NotFoundPage() {
  const navigate = useNavigate();

  const handleGoBack = () => {
    if (hasSafeInAppHistory()) {
      navigate(-1);
      return;
    }

    navigate('/');
  };

  return (
    <main ref={protectedSurface} className="not-found-page">
      <section className="not-found-page__layout" aria-labelledby="not-found-title">
        <div
          className="not-found-page__visual"
          role="img"
          aria-label="Señal visual de error 404 de Lanzo POS"
        >
          <p className="not-found-page__code" aria-hidden="true">404</p>
          <NotFoundBarcode />
        </div>

        <div className="not-found-page__content">
          <h1 id="not-found-title">No encontramos esta ruta</h1>
          <p className="not-found-page__description">
            La dirección puede estar incompleta o haber cambiado.
          </p>

          <div className="not-found-page__actions">
            <button
              type="button"
              className="ui-button ui-button--primary not-found-page__action"
              onClick={() => navigate('/')}
            >
              <Home size={18} aria-hidden="true" />
              Ir al punto de venta
            </button>
            <button
              type="button"
              className="ui-button ui-button--secondary not-found-page__action"
              onClick={handleGoBack}
            >
              <ArrowLeft size={18} aria-hidden="true" />
              Volver atrás
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}

export default NotFoundPage;
