// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import toast from 'react-hot-toast';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import ProductShareMenu from '../../components/ecommerce/ProductShareMenu';
import { publicStoreRoutes } from '../publicStoreRoutes';

vi.mock('../../pages/PublicStorePage', () => ({ default: () => <ProductShareMenu context="store" enabled slug="tienda" product={{ id: '1', name: 'Crema', shareCode: 'Ab12Cd34Ef56Gh', shareRevision: '0123456789abcdef01234567' }} /> }));

beforeEach(() => { window.matchMedia = vi.fn(() => ({ matches: false, addListener() {}, removeListener() {} })); });
afterEach(() => { cleanup(); toast.remove(); vi.restoreAllMocks(); delete navigator.clipboard; delete document.execCommand; });

it('renders one public toaster and reports the actual clipboard result', async () => {
  let clipboard = '';
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value) => { clipboard = value; } } });
  const mounted = render(<RouterProvider router={createMemoryRouter(publicStoreRoutes, { initialEntries: ['/negocio'] })} />);
  fireEvent.click(mounted.container.querySelector('summary'));
  fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copiar enlace corto' }));
  expect(await screen.findByText('Enlace corto del producto copiado.')).toBeInTheDocument();
  expect(clipboard).toBe('https://lanzo-store.vercel.app/tienda/producto/crema-Ab12Cd34Ef56Gh');
  expect(screen.getAllByText('Enlace corto del producto copiado.')).toHaveLength(1);
});

it('reports the Store message copy through the public toaster', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const { container } = render(<RouterProvider router={createMemoryRouter(publicStoreRoutes, { initialEntries: ['/negocio'] })} />);
  fireEvent.click(container.querySelector('summary'));
  fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copiar mensaje' }));
  expect(await screen.findByText('Mensaje copiado.')).toBeInTheDocument();
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining('Mira este producto, podría interesarte.'));
  expect(screen.getAllByText('Mensaje copiado.')).toHaveLength(1);
});

it('renders a copy error when both clipboard paths fail', async () => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
  document.execCommand = vi.fn(() => false);
  const { container } = render(<RouterProvider router={createMemoryRouter(publicStoreRoutes, { initialEntries: ['/negocio'] })} />);
  fireEvent.click(container.querySelector('summary'));
  fireEvent.click(screen.getByRole('button', { name: 'Opciones para compartir' }));
  fireEvent.click(screen.getByRole('button', { name: 'Copiar mensaje' }));
  await waitFor(() => expect(screen.getByText('No se pudo copiar el mensaje en este dispositivo.')).toBeInTheDocument());
  expect(document.execCommand).toHaveBeenCalledWith('copy');
});
