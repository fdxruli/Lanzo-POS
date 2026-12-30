import PublicStoreErrorBoundary from '../components/ecommerce/public/PublicStoreErrorBoundary';
import PublicStoreStatusScreen from '../components/ecommerce/public/PublicStoreStatusScreen';
import PublicLanzoLandingPage from '../pages/PublicLanzoLandingPage';
import PublicOrderTrackingPage from '../pages/PublicOrderTrackingPage';
import PublicStoreHomePage from '../pages/PublicStoreHomePage';
import PublicStorePage from '../pages/PublicStorePage';
import GlobalToaster from '../components/layout/GlobalToaster';

export function PublicStoreNotFoundPage() {
  return (
    <PublicStoreStatusScreen
      type="invalid"
      title="Enlace de tienda no válido"
      description="No pudimos identificar la tienda. Revisa que el enlace esté completo y vuelve a intentarlo."
    />
  );
}

export function PublicStoreRouteErrorPage() {
  return (
    <PublicStoreStatusScreen
      type="error"
      title="No se pudo abrir la tienda"
      description="Recarga la página para intentarlo nuevamente."
      actionLabel="Recargar"
      onAction={() => window.location.reload()}
    />
  );
}

const withPublicBoundary = (element) => (
  <><PublicStoreErrorBoundary>{element}</PublicStoreErrorBoundary><GlobalToaster /></>
);

export const publicStoreRoutes = [
  {
    path: '/',
    element: withPublicBoundary(<PublicStoreHomePage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/conoce-lanzo',
    element: withPublicBoundary(<PublicLanzoLandingPage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/:slug/pedido/:trackingToken',
    element: withPublicBoundary(<PublicOrderTrackingPage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/:slug/producto/:publishedProductId',
    element: withPublicBoundary(<PublicStorePage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/:slug',
    element: withPublicBoundary(<PublicStorePage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/tienda/:slug/pedido/:trackingToken',
    element: withPublicBoundary(<PublicOrderTrackingPage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/tienda/:slug',
    element: withPublicBoundary(<PublicStorePage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '/tienda',
    element: withPublicBoundary(<PublicStoreNotFoundPage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  },
  {
    path: '*',
    element: withPublicBoundary(<PublicStoreNotFoundPage />),
    errorElement: withPublicBoundary(<PublicStoreRouteErrorPage />)
  }
];
