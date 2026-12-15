import { createRoot } from 'react-dom/client';
import ProductShareMenu from '../../../src/components/ecommerce/ProductShareMenu.jsx';

const product = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Producto de aceptación',
  price: 99,
  currency: 'MXN',
  isPublished: true,
  shareCode: 'Ab12Cd34Ef56Gh',
  shareRevision: '0123456789abcdef01234567',
};

createRoot(document.getElementById('root')).render(
  <ProductShareMenu
    product={product}
    slug="tienda-segura"
    storeName="Tienda de aceptación"
    enabled
  />,
);
