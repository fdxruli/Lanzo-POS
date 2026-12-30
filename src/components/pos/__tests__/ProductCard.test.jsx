// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

afterEach(cleanup);

vi.mock('../../common/LazyImage', () => ({
  default: ({ alt }) => <div role="img" aria-label={alt} />
}));

vi.mock('../../common/Logo', () => ({
  LogoMark: ({ className }) => (
    <svg className={className} data-testid="lanzo-product-placeholder" aria-hidden="true" />
  )
}));

import ProductCard from '../ProductCard';

describe('ProductCard variant badge', () => {
  const features = { hasVariants: true };
  const product = {
    id: 'product-1',
    name: 'Playera',
    price: 150,
    stock: 5,
    trackStock: true,
    batchManagement: { enabled: true }
  };

  it('does not show the variant badge for a generic stock batch', () => {
    render(
      <ProductCard
        features={features}
        product={product}
        onCardClick={vi.fn()}
        hasAvailableVariants={false}
      />
    );

    expect(screen.queryByText('Variantes')).not.toBeInTheDocument();
  });

  it('shows the variant badge when a real variant is available', () => {
    render(
      <ProductCard
        features={features}
        product={product}
        onCardClick={vi.fn()}
        hasAvailableVariants
      />
    );

    expect(screen.getByText('Variantes')).toBeInTheDocument();
  });
});

describe('ProductCard product image placeholder', () => {
  const features = {};
  const baseProduct = {
    id: 'product-2',
    name: 'Cafe molido',
    price: 85,
    stock: 10,
    trackStock: true
  };

  it('shows the Lanzo mark when the product has no assigned image', () => {
    render(
      <ProductCard
        features={features}
        product={{ ...baseProduct, image: '' }}
        onCardClick={vi.fn()}
      />
    );

    expect(screen.getByLabelText('Producto sin foto')).toBeInTheDocument();
    expect(screen.getByTestId('lanzo-product-placeholder')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: baseProduct.name })).not.toBeInTheDocument();
  });

  it('uses the product image when one is assigned', () => {
    render(
      <ProductCard
        features={features}
        product={{ ...baseProduct, image: 'product-image-key' }}
        onCardClick={vi.fn()}
      />
    );

    expect(screen.getByRole('img', { name: baseProduct.name })).toBeInTheDocument();
    expect(screen.queryByLabelText('Producto sin foto')).not.toBeInTheDocument();
  });
});

describe('ProductCard pharmacist information', () => {
  const pharmacyFeatures = { activeRubros: ['farmacia'] };

  it('shows one active ingredient, concentration, commercial pack, price and stock without a search prop', () => {
    render(<ProductCard
      features={pharmacyFeatures}
      product={{
        id: 'paracetamol-500', name: 'Paracetamol', price: 30, stock: 10, trackStock: true,
        activeSubstance: 'Paracetamol',
        metadata: { pharmacy: {
          kind: 'medicine', dosageFormCode: 'tablet',
          commercialPresentation: { version: 1, packageType: 'box', contentAmount: 10, contentUnit: 'tableta' },
          composition: { version: 1, activeIngredients: [{
            activeIngredientId: 'ai-paracetamol', name: 'Paracetamol', amount: 500, unit: 'mg', basisAmount: 1, basisUnit: 'tableta'
          }] }
        } }
      }}
      showPharmacySummary
      onCardClick={vi.fn()}
    />);

    expect(screen.getByText('500 mg por tableta')).toBeInTheDocument();
    expect(screen.getByText('Tableta · Caja con 10 tabletas')).toBeInTheDocument();
    expect(screen.getByText('$30.00')).toBeInTheDocument();
    expect(screen.getByText('10 disponibles')).toBeInTheDocument();
    expect(screen.getByLabelText('Información farmacéutica del producto')).not.toHaveTextContent('Paracetamol');
  });

  it('keeps multi-ingredient names paired with each concentration', () => {
    render(<ProductCard
      features={pharmacyFeatures}
      product={{
        id: 'combined-medicine', name: 'Paracetamol Cafeína', price: 45, stock: 8, trackStock: true,
        metadata: { pharmacy: {
          kind: 'medicine', dosageFormCode: 'tablet',
          commercialPresentation: { version: 1, packageType: 'box', contentAmount: 20, contentUnit: 'tableta' },
          composition: { version: 1, activeIngredients: [
            { activeIngredientId: 'ai-paracetamol', name: 'Paracetamol', amount: 500, unit: 'mg', basisAmount: 1, basisUnit: 'tableta' },
            { activeIngredientId: 'ai-caffeine', name: 'Cafeína', amount: 65, unit: 'mg', basisAmount: 1, basisUnit: 'tableta' }
          ] }
        } }
      }}
      showPharmacySummary
      onCardClick={vi.fn()}
    />);

    expect(screen.getByText('Paracetamol 500 mg por tableta + Cafeína 65 mg por tableta')).toBeInTheDocument();
    expect(screen.getByText('Tableta · Caja con 20 tabletas')).toBeInTheDocument();
  });
});

describe('ProductCard: mercancía comprometida en POS', () => {
  const base = { id: 'shirt', name: 'Playera negra', price: 100, stock: 2, committedStock: 2, trackStock: true };
  it('distingue dos unidades comprometidas del agotamiento físico y permite consultar con toque y teclado', () => {
    const onCardClick = vi.fn();
    const onBlockedClick = vi.fn();
    render(<ProductCard product={base} features={{}} onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    const card = screen.getByRole('button');
    expect(screen.getByText('0 disponibles · 2 comprometidas')).toBeInTheDocument();
    expect(screen.getByText('Comprometido')).toBeInTheDocument();
    expect(card).toHaveAttribute('tabindex', '0');
    fireEvent.click(card);
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: ' ' });
    expect(onBlockedClick).toHaveBeenCalledTimes(3);
    expect(onCardClick).not.toHaveBeenCalled();
  });
  it('no llama agotado a un producto sin stock verificable', () => {
    const onCardClick = vi.fn(), onBlockedClick = vi.fn();
    render(<ProductCard product={{ ...base, stock: Number.NaN }} features={{}}
      onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    expect(screen.getByText('Inventario por verificar')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(onBlockedClick).toHaveBeenCalledOnce();
    expect(onCardClick).not.toHaveBeenCalled();
  });
  it('oculta existencias anteriores mientras la disponibilidad Cloud espera verificación', () => {
    const onCardClick = vi.fn(), onBlockedClick = vi.fn();
    render(<ProductCard product={{ ...base, availabilityVerificationPending: true }} features={{}}
      onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    expect(screen.getByText('Disponibilidad pendiente de verificación')).toBeInTheDocument();
    expect(screen.getByText('Por verificar')).toBeInTheDocument();
    expect(screen.queryByText('2 disponibles')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(onBlockedClick).not.toHaveBeenCalled();
    expect(onCardClick).toHaveBeenCalledOnce();
    expect(screen.getByRole('button')).not.toHaveClass('product-card--out-of-stock');
  });
  it('distingue agotamiento físico y acepta seleccionar al liberarse la reserva', () => {
    const onCardClick = vi.fn(), onBlockedClick = vi.fn();
    const { rerender } = render(<ProductCard product={{ ...base, stock: 0, committedStock: 0 }} features={{}}
      onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    expect(screen.getByText('AGOTADO')).toBeInTheDocument();
    rerender(<ProductCard product={{ ...base, committedStock: 0 }} features={{}}
      onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    expect(screen.getByText('Stock bajo · 2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button'));
    expect(onCardClick).toHaveBeenCalledOnce();
    expect(onBlockedClick).not.toHaveBeenCalled();
  });
  it('no inventa reservas para productos sin control de inventario', () => {
    const onCardClick = vi.fn(), onBlockedClick = vi.fn();
    render(<ProductCard product={{ ...base, trackStock: false, batchManagement: { enabled: true } }}
      features={{ hasVariants: false }} onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onCardClick).toHaveBeenCalledOnce();
    expect(onBlockedClick).not.toHaveBeenCalled();
  });
  it('permite abrir el selector de variantes aunque el total del padre esté comprometido', () => {
    const onCardClick = vi.fn(), onBlockedClick = vi.fn();
    render(<ProductCard product={{ ...base, batchManagement: { enabled: true } }}
      features={{ hasVariants: true }} onCardClick={onCardClick} onBlockedClick={onBlockedClick} />);
    fireEvent.click(screen.getByRole('button'));
    expect(onCardClick).toHaveBeenCalledOnce();
    expect(onBlockedClick).not.toHaveBeenCalled();
  });

  it('distingue lotes vigentes y vencidos, conserva las existencias padre y representa $9.96', () => {
    const product = {
      id: 'qa-cad-med-b', name: 'QA-CAD-MED-B', price: 9.96, stock: 42,
      committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    };
    const { rerender } = render(<ProductCard product={product} features={{}} onCardClick={vi.fn()} />);
    expect(screen.getByText('Existencias por verificar')).toBeInTheDocument();
    expect(screen.queryByText('42 disponibles')).not.toBeInTheDocument();
    expect(screen.getByText('$9.96')).toBeInTheDocument();

    rerender(<ProductCard
      product={product}
      features={{}}
      onCardClick={vi.fn()}
      strictExpiryStatus={{
        blocked: false,
        reason: 'strict_with_current_batch',
        availableCurrentStock: 24,
        expiredAvailableStock: 18,
        totalAvailableBatchStock: 42,
        batchRecordCount: 4,
        verificationPending: false
      }}
    />);

    expect(screen.getByText('24 vigentes para venta · 18 vencidas')).toBeInTheDocument();
    expect(screen.getByText('Físicas 42 · comprometidas 0 · disponibilidad aritmética 42')).toBeInTheDocument();
    expect(screen.getByRole('button')).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('muestra existencia pendiente cuando todavía no hay lotes, sin afirmar agotamiento', () => {
    const product = {
      id: 'strict-without-lots', name: 'Sin lotes', price: 9.96, stock: 0,
      committedStock: 0, trackStock: true, expirationMode: 'STRICT',
      batchManagement: { enabled: true }
    };
    render(<ProductCard product={product} features={{}} onCardClick={vi.fn()} strictExpiryBlocked
      strictExpiryStatus={{ blocked: true, reason: 'strict_without_current_batch', batchRecordCount: 0 }} />);

    expect(screen.getByText('Sin lotes registrados · existencia por verificar')).toBeInTheDocument();
    expect(screen.queryByText('AGOTADO')).not.toBeInTheDocument();
    expect(screen.queryByText('Agotado')).not.toBeInTheDocument();
    expect(screen.getByRole('button')).toHaveAttribute('aria-disabled', 'true');
  });

  it('conserva caducidad próxima como advertencia sin bloquear lotes vigentes', () => {
    const expiry = new Date();
    expiry.setUTCDate(expiry.getUTCDate() + 3);
    const onCardClick = vi.fn();
    const product = {
      id: 'strict-near-expiry', name: 'Medicamento próximo a caducar', price: 9.96, stock: 2,
      committedStock: 0, trackStock: true, expirationMode: 'STRICT', batchManagement: { enabled: true }
    };
    render(<ProductCard
      product={product}
      features={{}}
      onCardClick={onCardClick}
      strictExpiryStatus={{
        blocked: false, reason: 'strict_with_current_batch', availableCurrentStock: 2,
        expiredAvailableStock: 0, totalAvailableBatchStock: 2, batchRecordCount: 1,
        verificationPending: false,
        recommendedBatch: { id: 'lot-near-expiry', stock: 2, committedStock: 0, expiryDate: expiry.toISOString().slice(0, 10) }
      }}
    />);

    expect(screen.getByText('2 vigentes para venta')).toBeInTheDocument();
    expect(screen.getByText(/Caduca en \d+ días/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Stock bajo');
    fireEvent.click(screen.getByRole('button'));
    expect(onCardClick).toHaveBeenCalledOnce();
  });

  it('no presenta cantidades vendibles cuando la lectura STRICT está pendiente', () => {
    render(<ProductCard
      product={{
        id: 'strict-verification-pending', name: 'Medicamento por verificar', price: 9.96, stock: 2,
        committedStock: 0, trackStock: true, expirationMode: 'STRICT', batchManagement: { enabled: true }
      }}
      features={{}}
      onCardClick={vi.fn()}
      strictExpiryStatus={{
        blocked: false, reason: 'strict_with_current_batch', availableCurrentStock: 2,
        expiredAvailableStock: 0, totalAvailableBatchStock: 2, batchRecordCount: 1,
        verificationPending: true
      }}
    />);

    expect(screen.getByText('Existencias por verificar')).toBeInTheDocument();
    expect(screen.queryByText('2 vigentes para venta')).not.toBeInTheDocument();
    expect(screen.queryByText(/0 vencidas/)).not.toBeInTheDocument();
  });
});
