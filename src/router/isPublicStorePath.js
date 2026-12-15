export function isPublicStorePath(pathname = '') {
  const normalizedPath = typeof pathname === 'string' ? pathname : '';
  return /^\/[^/?#]+\/producto\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/?$/i.test(normalizedPath)
    || /^\/tienda\/[^/?#]+(?:\/pedido\/[^/?#]+)?\/?$/.test(normalizedPath)
    || /^\/tienda\/?$/.test(normalizedPath)
    || /^\/conoce-lanzo\/?$/.test(normalizedPath);
}

export default isPublicStorePath;
