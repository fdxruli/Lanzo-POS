export const ADMIN_ROUTE_PATHS = Object.freeze({
  pos: '/',
  urgentRenewal: '/renovacion-urgente',
  cashRegister: 'caja',
  orders: 'pedidos',
  onlineOrders: 'pedidos-online',
  products: 'productos',
  customers: 'clientes',
  loyalty: 'fidelizacion',
  sales: 'ventas',
  reportsAlias: 'reportes',
  layawaysAlias: 'apartados',
  aiAgents: 'agentes-ia',
  onlinePortal: 'portal-online',
  supplierCatalog: 'proveedores',
  settings: 'configuracion',
  about: 'acerca-de',
});

export const ADMIN_ROUTE_ALIASES = Object.freeze({
  [ADMIN_ROUTE_PATHS.reportsAlias]: `/${ADMIN_ROUTE_PATHS.sales}`,
  [ADMIN_ROUTE_PATHS.layawaysAlias]: `/${ADMIN_ROUTE_PATHS.customers}`,
});

const absoluteRoutePaths = Object.values(ADMIN_ROUTE_PATHS).map((path) => (
  path.startsWith('/') ? path : `/${path}`
));

export const ADMIN_VALID_ROUTE_PATHS = Object.freeze([
  ...new Set(['/', ...absoluteRoutePaths]),
]);

const normalizePathname = (pathname) => {
  const rawPath = typeof pathname === 'string' ? pathname : '/';
  let decodedPath = rawPath.split(/[?#]/, 1)[0] || '/';

  try {
    decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // An invalid percent escape cannot match any registered static route.
  }

  return decodedPath.replace(/\/+$/, '').toLowerCase() || '/';
};

const normalizedValidPaths = new Set(ADMIN_VALID_ROUTE_PATHS.map(normalizePathname));

export const isAdminNotFoundPath = (pathname) => (
  !normalizedValidPaths.has(normalizePathname(pathname))
);
