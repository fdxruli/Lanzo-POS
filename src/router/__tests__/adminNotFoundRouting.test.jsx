// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { ADMIN_NOT_FOUND_ROUTE } from '../adminNotFoundRoute';
import { ADMIN_ROUTE_PATHS, ADMIN_VALID_ROUTE_PATHS, isAdminNotFoundPath } from '../adminRoutePaths';
import {
  encodeNotFoundBarcodeValue,
  getNotFoundBarcodeValue,
} from '../../utils/notFoundBarcode';

const notFoundStyles = readFileSync(resolve(process.cwd(), 'src/pages/NotFoundPage.css'), 'utf8');
const adminLayoutSource = readFileSync(resolve(process.cwd(), 'src/components/layout/Layout.jsx'), 'utf8');

const createAdminRouter = (initialEntries) => createMemoryRouter([
  {
    path: '/',
    element: <div data-testid="admin-shell"><Outlet /></div>,
    children: [
      { index: true, element: <p>Inicio del punto de venta</p> },
      { path: 'acerca-de', element: <h1>Acerca de</h1> },
      { path: 'configuracion', element: <h1>Configuración</h1> },
      { path: 'productos', element: <h1>Productos</h1> },
      { path: ADMIN_ROUTE_PATHS.loyalty, element: <h1>Fidelización</h1> },
      ADMIN_NOT_FOUND_ROUTE,
    ],
  },
], { initialEntries });

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute('data-theme');
  window.history.replaceState(null, '', '/');
});

describe('ruta 404 del POS', () => {
  it('reconoce rutas administrativas válidas y limita el wildcard a rutas desconocidas', () => {
    expect(ADMIN_ROUTE_PATHS.loyalty).toBe('fidelizacion');
    expect(ADMIN_VALID_ROUTE_PATHS).toContain('/fidelizacion');
    ADMIN_VALID_ROUTE_PATHS.forEach((path) => {
      expect(isAdminNotFoundPath(path)).toBe(false);
      expect(isAdminNotFoundPath(path === '/' ? '/' : `${path}/`)).toBe(false);
    });

    expect(isAdminNotFoundPath('/ruta-que-no-existe')).toBe(true);
    expect(isAdminNotFoundPath('/productos/segmento-desconocido')).toBe(true);
    expect(isAdminNotFoundPath('/RENOVACION-URGENTE')).toBe(false);
  });

  it('mantiene viewport y áreas seguras, y adapta la composición a pantalla estrecha y horizontal', () => {
    expect(notFoundStyles).toContain('100dvh');
    expect(notFoundStyles).toContain('env(safe-area-inset-top');
    expect(notFoundStyles).toContain('overflow-y: auto');
    expect(notFoundStyles).toContain('@media (min-width: 800px)');
    expect(notFoundStyles).toContain('@media (min-width: 1200px)');
    expect(notFoundStyles).toContain('@media (max-height: 30rem) and (orientation: landscape)');
    expect(notFoundStyles).toContain('min-height: 44px');
  });
  it('muestra el 404 de Lanzo POS con una ruta clara para recuperarse', () => {
    const { container } = render(<RouterProvider router={createAdminRouter(['/ruta-que-no-existe'])} />);

    expect(screen.getByTestId('admin-shell')).toBeInTheDocument();
    expect(container.querySelector('.not-found-page__card')).not.toBeInTheDocument();
    expect(container.querySelector('.not-found-barcode')).toBeInTheDocument();
    expect(container.querySelector('.not-found-barcode').closest('.not-found-page__card')).toBeNull();
    expect(screen.getByRole('img', {
      name: 'Señal visual de error 404 de Lanzo POS',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'No encontramos esta ruta' })).toBeInTheDocument();
    expect(screen.getByText('La dirección puede estar incompleta o haber cambiado.')).toBeInTheDocument();
    expect(screen.getByText('LANZO POS')).toBeInTheDocument();
    expect(screen.queryByText('CÓDIGO DE RUTA')).not.toBeInTheDocument();
    expect(screen.queryByText('LANZO-POS-404-CLARO')).not.toBeInTheDocument();
    expect(screen.queryByText(/NOT FOUND/i)).not.toBeInTheDocument();
  });

  it('mantiene el 404 fuera de la recuperación de errores de sección', () => {
    expect(adminLayoutSource).toMatch(
      /isNotFoundPage\s*\?\s*\([\s\S]*?<Outlet \/>[\s\S]*?:\s*\([\s\S]*?<AdminRouteRecoveryRegion>/
    );
  });

  it.each([
    ['/acerca-de', 'Acerca de'],
    ['/configuracion', 'Configuración'],
    ['/productos', 'Productos'],
    ['/fidelizacion', 'Fidelización'],
  ])('deja que la ruta válida %s gane sobre el fallback', (path, heading) => {
    render(<RouterProvider router={createAdminRouter([path])} />);

    expect(screen.getByRole('heading', { name: heading })).toBeInTheDocument();
    expect(screen.queryByRole('heading', {
      name: 'Parece que esta página no existe',
    })).not.toBeInTheDocument();
  });

  it('el botón de inicio navega al POS sin recargar ni cambiar el shell', async () => {
    const user = userEvent.setup();
    render(<RouterProvider router={createAdminRouter(['/ruta-que-no-existe'])} />);

    await user.click(screen.getByRole('button', { name: 'Ir al punto de venta' }));

    expect(screen.getByText('Inicio del punto de venta')).toBeInTheDocument();
    expect(screen.getByTestId('admin-shell')).toBeInTheDocument();
  });

  it('expone las acciones con nombres claros y recorrido por teclado', async () => {
    const user = userEvent.setup();
    render(<RouterProvider router={createAdminRouter(['/ruta-que-no-existe'])} />);

    const goHome = screen.getByRole('button', { name: 'Ir al punto de venta' });
    const goBack = screen.getByRole('button', { name: 'Volver atrás' });

    await user.tab();
    expect(goHome).toHaveFocus();
    await user.tab();
    expect(goBack).toHaveFocus();
  });

  it('vuelve a / cuando no hay historial interno confiable', async () => {
    const user = userEvent.setup();
    window.history.replaceState({ idx: 0 }, '', '/');
    render(<RouterProvider router={createAdminRouter(['/ruta-que-no-existe'])} />);

    await user.click(screen.getByRole('button', { name: 'Volver atrás' }));

    expect(screen.getByText('Inicio del punto de venta')).toBeInTheDocument();
  });

  it('usa el historial interno cuando existe una ruta previa', async () => {
    const user = userEvent.setup();
    window.history.replaceState({ idx: 1 }, '', '/');
    render(<RouterProvider router={createAdminRouter(['/productos', '/ruta-que-no-existe'])} />);

    await user.click(screen.getByRole('button', { name: 'Volver atrás' }));

    expect(screen.getByRole('heading', { name: 'Productos' })).toBeInTheDocument();
  });

  it('codifica Lanzo POS y cambia de forma determinista con el tema', async () => {
    const { container } = render(<RouterProvider router={createAdminRouter(['/ruta-que-no-existe'])} />);
    const barcode = container.querySelector('[data-barcode-value]');

    expect(getNotFoundBarcodeValue('light')).toBe('LANZO-POS-404-CLARO');
    expect(getNotFoundBarcodeValue('dark')).toBe('LANZO-POS-404-OSCURO');
    expect(encodeNotFoundBarcodeValue(getNotFoundBarcodeValue('light')))
      .not.toBe(encodeNotFoundBarcodeValue(getNotFoundBarcodeValue('dark')));
    expect(barcode).toHaveAttribute('data-barcode-value', 'LANZO-POS-404-CLARO');

    document.documentElement.setAttribute('data-theme', 'dark');

    await waitFor(() => {
      expect(barcode).toHaveAttribute('data-barcode-value', 'LANZO-POS-404-OSCURO');
      expect(screen.getByText('LANZO POS')).toBeInTheDocument();
      expect(screen.queryByText('LANZO-POS-404-OSCURO')).not.toBeInTheDocument();
    });
  });
});
