// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import PublicStoreHeader from '../PublicStoreHeader';

const portal = {
  name: 'Café Nube',
  businessType: ['food_service'],
  headline: 'Café de especialidad y pan recién hecho.',
  description: 'Un espacio para disfrutar café mexicano y pan artesanal.',
  logoUrl: 'https://fixtures.lanzo.invalid/logo.png',
  coverImageUrl: 'https://fixtures.lanzo.invalid/cover.jpg',
  address: 'Av. Central 123, Centro',
  whatsappPhone: '+52 (55) 1234-5678',
  contactEmail: 'hola@cafenube.example',
  minOrderTotal: 350,
  pickupEnabled: true,
  deliveryEnabled: true
};

const openAvailability = {
  code: 'OPEN',
  acceptingOrders: true
};

afterEach(cleanup);

describe('PublicStoreHeader', () => {
  it('shows the store identity with accessible cover and logo images', () => {
    render(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    expect(screen.getByRole('heading', { level: 1, name: 'Café Nube' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'Portada de Café Nube' }))
      .toHaveAttribute('src', portal.coverImageUrl);
    expect(screen.getByRole('img', { name: 'Logo de Café Nube' }))
      .toHaveAttribute('src', portal.logoUrl);
    expect(screen.getByText('Restaurante / Cocina')).toBeInTheDocument();
  });

  it('keeps the original cover and logo fallback when images are unavailable', () => {
    render(
      <PublicStoreHeader
        portal={{ ...portal, coverImageUrl: '', logoUrl: '' }}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    expect(screen.getByRole('img', { name: 'Portada de Café Nube' }))
      .toHaveClass('public-safe-image--fallback');
    expect(screen.getByRole('img', { name: 'Logo de Café Nube' }))
      .toHaveClass('public-safe-image--fallback');
  });

  it('adapts the cover container to a portrait image without changing its aspect ratio', () => {
    render(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    const cover = screen.getByRole('img', { name: 'Portada de Café Nube' });
    Object.defineProperty(cover, 'naturalWidth', { configurable: true, value: 900 });
    Object.defineProperty(cover, 'naturalHeight', { configurable: true, value: 1200 });
    fireEvent.load(cover);

    expect(cover).toHaveClass('public-store-header__cover--portrait');
    expect(cover.parentElement).toHaveAttribute('data-cover-orientation', 'portrait');
  });

  it('keeps a horizontal cover in the wide banner layout', () => {
    render(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    const cover = screen.getByRole('img', { name: 'Portada de Café Nube' });
    Object.defineProperty(cover, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(cover, 'naturalHeight', { configurable: true, value: 600 });
    fireEvent.load(cover);

    expect(cover).not.toHaveClass('public-store-header__cover--portrait');
    expect(cover.parentElement).toHaveAttribute('data-cover-orientation', 'landscape');
  });

  it('shows long business names without changing the single h1 hierarchy', () => {
    const longName = 'Mercado Artesanal, Café y Pan de la Colonia del Centro';
    render(
      <PublicStoreHeader
        portal={{ ...portal, name: longName }}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    expect(screen.getByRole('heading', { level: 1, name: longName })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('labels order availability from the real order state', () => {
    const { rerender } = render(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    expect(screen.getByRole('status')).toHaveTextContent('Pedidos');
    expect(screen.getByRole('status')).toHaveTextContent('Pedidos abiertos');
    expect(screen.getByRole('status')).toHaveTextContent('recibiendo pedidos');
    expect(screen.getByRole('status', { name: /Disponibilidad para pedidos: Abierto/ })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('data-order-state', 'open');

    rerender(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={{ code: 'OUTSIDE_BUSINESS_HOURS', acceptingOrders: false }}
      />
    );

    expect(screen.getByRole('status')).toHaveTextContent('Cerrado');
    expect(screen.getByRole('status')).toHaveAttribute('data-order-state', 'closed');

    rerender(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={{ code: 'ORDERS_PAUSED', acceptingOrders: false }}
      />
    );

    expect(screen.getByRole('status')).toHaveTextContent('Pedidos pausados');
    expect(screen.getByRole('status')).toHaveAttribute('data-order-state', 'paused');
    expect(screen.getByRole('status')).not.toHaveTextContent('Abierto');
  });

  it('keeps business hours separate from whether legacy data accepts orders', () => {
    const today = new Date().getDay();
    render(
      <PublicStoreHeader
        portal={portal}
        hours={{
          weekly: [{ weekday: today, isOpen: true, opensAt: '09:00', closesAt: '18:00' }],
          exceptions: []
        }}
        availability={{ legacy: true }}
      />
    );

    expect(screen.getByRole('status')).toHaveTextContent('No acepta pedidos');
    expect(screen.getByRole('status')).toHaveTextContent('Abierto hoy de 09:00 a 18:00');
  });

  it('shows store information directly with one accessible contact link per configured channel', () => {
    render(
      <PublicStoreHeader
        portal={portal}
        hours={{ weekly: [], exceptions: [] }}
        availability={openAvailability}
      />
    );

    const primary = document.querySelector('.public-store-header__primary');
    const logo = screen.getByRole('img', { name: `Logo de ${portal.name}` });
    expect(logo.parentElement).toHaveClass('public-store-header__content');
    expect(primary).not.toContainElement(logo);
    expect(primary).toContainElement(screen.getByRole('heading', { name: portal.name }));
    expect(primary).toContainElement(screen.getByText(portal.description));
    expect(primary).toContainElement(screen.getByRole('status'));
    expect(document.querySelectorAll('.public-store-header__overview > .public-store-header__info-block')).toHaveLength(3);
    expect(screen.getAllByText(portal.address)).toHaveLength(1);
    expect(screen.getByRole('link', { name: `WhatsApp ${portal.whatsappPhone}` }))
      .toHaveAttribute('href', 'https://wa.me/525512345678');
    expect(screen.getByRole('link', { name: `Correo electrónico ${portal.contactEmail}` }))
      .toHaveAttribute('href', `mailto:${portal.contactEmail}`);
    const sales = screen.getByRole('region', { name: 'Cómo recibir tu pedido' });
    expect(within(sales).getByText('Pedido mínimo')).toBeInTheDocument();
    expect(within(sales).getByText('$350.00')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Contacto' })).queryByText('Pedido mínimo')).not.toBeInTheDocument();
    expect(screen.getAllByText('Recoger en negocio')).toHaveLength(1);
    expect(screen.getAllByText('Entrega a domicilio')).toHaveLength(1);
    expect(screen.queryByText('Información')).not.toBeInTheDocument();
    expect(document.querySelector('.public-store-header__information')).toBeNull();
  });
  it.each([0, null, -1, 'invalid'])('omits an unconfigured minimum (%s)', (minOrderTotal) => {
    render(<PublicStoreHeader portal={{ ...portal, minOrderTotal }} availability={openAvailability} />);
    expect(screen.queryByText('Pedido mínimo')).not.toBeInTheDocument();
  });

  it('keeps a configured minimum visible without contacts or fulfillment', () => {
    render(<PublicStoreHeader portal={{ ...portal, whatsappPhone: '', contactEmail: '', pickupEnabled: false, deliveryEnabled: false }} availability={openAvailability} />);
    expect(within(screen.getByRole('region', { name: 'Cómo recibir tu pedido' })).getByText('$350.00')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Contacto' })).not.toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Modalidades disponibles' })).not.toBeInTheDocument();
  });
});
