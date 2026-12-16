// @vitest-environment jsdom
import { grantTestActor } from '../../../services/auth/__tests__/actorAccessTestHarness';
import { actorRuntimeController } from '../../../services/auth/actorRuntimeController';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import toast from 'react-hot-toast';
import { createMemoryRouter, Link, MemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store/useAppStore';
import { ecommerceCatalogSyncService } from '../../../services/ecommerce/ecommerceCatalogSyncService';
import EcommercePortalSettings, { filterPublicCatalog } from '../EcommercePortalSettings';
import MessageModal from '../../common/MessageModal';
import { useMessageStore } from '../../../store/useMessageStore';
import {
  getEcommercePortal,
  listPublishedProducts,
  saveEcommercePortal,
  savePublishedProduct,
  setProductSharePromotionEligibility,
  setProductPublished
} from '../../../services/ecommerce/ecommerceAdminService';
import { IMAGE_UPLOAD_PURPOSES, uploadImageFile } from '../../../services/storage/imageUploadService';
import { reconcileLocalProductImageUploads } from '../../../services/products/productImageLifecycleCoordinator';

vi.mock('../../../services/storage/imageUploadService', () => ({
  IMAGE_UPLOAD_PURPOSES: { BUSINESS_LOGO: 'business-logo', BUSINESS_COVER: 'business-cover' },
  uploadImageFile: vi.fn(),
  reconcileStaleImageUploads: vi.fn(async () => ({ success: true, reconciled: 0, removed: 0 }))
}));

vi.mock('../../../services/products/productImageLifecycleCoordinator', () => ({
  reconcileLocalProductImageUploads: vi.fn(async () => ({ success: true, reconciled: 0, removed: 0 }))
}));

vi.mock('../../../services/ecommerce/ecommerceAdminService', () => ({
  getEcommercePortal: vi.fn(),
  listPublishedProducts: vi.fn(),
  saveEcommercePortal: vi.fn(),
  savePublishedProduct: vi.fn(),
  setProductSharePromotionEligibility: vi.fn(),
  setProductPublished: vi.fn(),
  syncPublishedCatalog: vi.fn(),
  saveOperatingSchedule: vi.fn(),
  setOrderPause: vi.fn()
}));

vi.mock('../../../services/products/productRepository', () => ({
  productRepository: {
    listProductsPage: vi.fn(),
    listCategories: vi.fn()
  }
}));

vi.mock('../EcommerceProductPublishModal', () => ({
  default: () => null
}));

vi.mock('../EcommercePortalCustomizationPanel', () => ({
  default: ({ onChange }) => (
    <fieldset>
      <legend>Identidad visual</legend>
      <span>Plantilla</span><span>Color principal</span><span>Color secundario</span>
      <span>Esquinas</span><span>Tipografía</span><span>Logo</span><span>Portada</span>
      <button type="button" onClick={() => onChange({
        templateCode: 'showcase', theme: {}, valid: true,
        logo: { value: null, intent: 'clear' },
        cover: { value: null, intent: 'preserve' }
      })}>Clear test logo</button>
      <button type="button" onClick={() => onChange({
        templateCode: 'showcase', theme: {}, valid: true,
        logo: { value: 'https://cdn.example/logo-new.png', intent: 'set' },
        cover: { value: 'https://cdn.example/cover-new.png', intent: 'set' }
      })}>Set test images</button>
      <button type="button" onClick={() => onChange({
        templateCode: 'showcase', theme: {}, valid: true,
        logo: { value: 'blob:preview', intent: 'set' },
        cover: { value: null, intent: 'clear' }
      })}>Set invalid test image</button>
      <button type="button" onClick={() => onChange({
        templateCode: 'compact', theme: { primaryColor: '#112233', fontStyle: 'editorial' }, valid: true,
        logo: { value: 'blob:logo-preview', intent: 'preserve' },
        cover: { value: 'blob:cover-preview', intent: 'preserve' }
      })}>Set local branding preview</button>
      <button type="button" onClick={() => onChange({
        templateCode: 'showcase', theme: {}, valid: true,
        logo: { value: 'blob:logo-pending', intent: 'set', file: new File(['logo'], 'logo.png', { type: 'image/png' }) },
        cover: { value: 'blob:cover-pending', intent: 'set', file: new File(['cover'], 'cover.png', { type: 'image/png' }) }
      })}>Set pending image files</button>
    </fieldset>
  )
}));

vi.mock('../EcommerceSiteBuilderFoundation', () => ({
  default: ({ portal, licenseKey, isPro, onDirtyChange }) => (
    <section data-testid="site-builder">
      <span>Editor visual del borrador</span>
      <output data-testid="builder-portal">{JSON.stringify(portal)}</output>
      <output data-testid="builder-license">{licenseKey}</output>
      <output data-testid="builder-plan">{String(isPro)}</output>
      <button type="button" onClick={() => onDirtyChange?.(true)}>Modificar borrador de prueba</button>
      <button type="button" onClick={() => onDirtyChange?.(false)}>Guardar borrador de prueba</button>
    </section>
  )
}));

const render = (ui, options) => {
  const view = rtlRender(<MemoryRouter>{ui}</MemoryRouter>, options);
  return {
    ...view,
    rerender: (nextUi) => view.rerender(<MemoryRouter>{nextUi}</MemoryRouter>)
  };
};

const successfulPortalResponse = {
  success: true,
  portal: null,
  plan: { code: 'free_trial', name: 'Plan Free' },
  features: { customSlug: false, deliveryPickupSettings: 'basic', maxPublishedProducts: 10 }
};

const DEFAULT_LICENSE_FEATURES = {
  ecommerce_portal_enabled: true,
  ecommerce_order_inbox: true
};

const setStoreState = ({
  role,
  settings = false,
  ecommerce = false,
  initializing = false,
  licenseStatus = 'active',
  licenseDetails = {
    license_key: 'license-fixture',
    features: DEFAULT_LICENSE_FEATURES
  }
}) => {
  actorRuntimeController.lock('test_session_reset');
  if (['admin', 'staff'].includes(role) && !initializing) {
    grantTestActor({ actorType: role, actorId: `${role}-fixture`, permissions: { settings, ecommerce } });
  }
  useAppStore.setState({
    currentAdminUser: role === 'admin' ? { id: 'admin-fixture' } : null,
    companyProfile: { name: 'Negocio de prueba' },
    currentDeviceRole: role,
    currentStaffUser: role === 'staff'
      ? { id: 'staff-fixture', permissions: { settings, ecommerce } }
      : null,
    licenseStatus,
    licenseDetails,
    _isInitializing: initializing
  });
};

const expectNoAdminRpcCalls = () => {
  expect(getEcommercePortal).not.toHaveBeenCalled();
  expect(listPublishedProducts).not.toHaveBeenCalled();
  expect(saveEcommercePortal).not.toHaveBeenCalled();
  expect(savePublishedProduct).not.toHaveBeenCalled();
  expect(setProductPublished).not.toHaveBeenCalled();
  expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
};

const expectNoAdminRpcCallsExceptInitialPortalRead = () => {
  expect(getEcommercePortal).toHaveBeenCalledTimes(1);
  expect(listPublishedProducts).not.toHaveBeenCalled();
  expect(saveEcommercePortal).not.toHaveBeenCalled();
  expect(savePublishedProduct).not.toHaveBeenCalled();
  expect(setProductPublished).not.toHaveBeenCalled();
  expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
};

describe('EcommercePortalSettings internal access guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getEcommercePortal.mockResolvedValue(successfulPortalResponse);
    listPublishedProducts.mockResolvedValue({ success: true, products: [] });
    setStoreState({ role: null, initializing: false, licenseDetails: null });
  });

  afterEach(() => {
    cleanup();
    setStoreState({ role: null, initializing: false, licenseDetails: null });
  });

  it('allows an admin device and loads the portal panel', async () => {
    act(() => setStoreState({ role: 'admin', settings: true }));

    render(<EcommercePortalSettings />);

    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Datos visibles para tus clientes')).not.toBeNull();
    expect(screen.queryByText('No tienes permiso para administrar el portal online.')).toBeNull();
  });

  it('keeps the Local tabs accessible before portal creation without enabling remote operations', async () => {
    act(() => setStoreState({ role: 'admin', settings: true }));

    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tablist', { name: 'Secciones del portal' })).toBeInTheDocument();
    ['Información', 'Catálogo', 'Operación', 'Diseño', 'Lanzo Nube'].forEach((name) => {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Catálogo' }));
    expect(screen.getByRole('tabpanel', { name: 'Catálogo' })).toBeInTheDocument();
    expect(screen.getByText(/Aún no se encontró una tienda configurada/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Publicar producto' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Operación' }));
    expect(screen.getByRole('tabpanel', { name: 'Operación' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Guardar horarios/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.getByRole('tabpanel', { name: 'Diseño' })).toBeInTheDocument();
    expect(screen.getByText('Diseño de tu tienda')).toBeInTheDocument();
    expect(screen.queryByText('Personaliza tu tienda y crea una experiencia única')).not.toBeInTheDocument();
    expect(screen.queryByTestId('site-builder')).not.toBeInTheDocument();
    expect(listPublishedProducts).not.toHaveBeenCalled();
    expect(savePublishedProduct).not.toHaveBeenCalled();
    expect(setProductPublished).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Ir a Información' }));
    expect(screen.getByRole('tabpanel', { name: 'Información' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Crear tienda' })).toBeInTheDocument();
    expect(saveEcommercePortal).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Ver beneficios' }));
    expect(screen.getByRole('tabpanel', { name: 'Lanzo Nube' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Lleva tu tienda al siguiente nivel' })).toHaveFocus();
    expect(screen.getByRole('heading', { name: 'Una tienda con identidad propia' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Más espacio para tus productos' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Mantén conectado tu catálogo' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Haz que tus clientes reconozcan tu tienda' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Más contexto para operar' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Conocer Lanzo Nube' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Conocer Lanzo Nube' })).toHaveAttribute('href', '/acerca-de');
    expect(screen.getByText('Consultar esta información no modifica tu licencia ni tu plan.')).toBeInTheDocument();
    expect(getEcommercePortal).toHaveBeenCalledTimes(1);
    expectNoAdminRpcCallsExceptInitialPortalRead();
  });

  it('supports arrow-key tab navigation and keeps every tab-panel association present', async () => {
    act(() => setStoreState({ role: 'admin', settings: true }));
    render(<EcommercePortalSettings />);

    const informationTab = await screen.findByRole('tab', { name: 'Información' });
    const tabs = screen.getAllByRole('tab');
    expect(informationTab).toHaveAttribute('tabIndex', '0');
    tabs.forEach((tab) => {
      const panel = document.getElementById(tab.getAttribute('aria-controls'));
      expect(panel).not.toBeNull();
      expect(panel).toHaveAttribute('role', 'tabpanel');
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
    });

    fireEvent.keyDown(informationTab, { key: 'ArrowRight' });
    const catalogTab = screen.getByRole('tab', { name: 'Catálogo' });
    expect(catalogTab).toHaveAttribute('aria-selected', 'true');
    expect(catalogTab).toHaveFocus();
    expect(catalogTab).toHaveAttribute('tabIndex', '0');
  });

  it('does not show Lanzo Nube when the plan response cannot be confirmed', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: null,
      features: successfulPortalResponse.features
    });
    act(() => setStoreState({ role: 'admin', settings: true }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tab', { name: 'Información' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
  });

  it('does not show Lanzo Nube during a license grace period', async () => {
    act(() => setStoreState({ role: 'admin', settings: true, licenseStatus: 'grace_period' }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tab', { name: 'Información' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
  });

  it('does not show Lanzo Nube for an inconclusive license state', async () => {
    act(() => setStoreState({ role: 'admin', settings: true, licenseStatus: 'validation_inconclusive' }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tab', { name: 'Información' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
  });

  it('does not show Lanzo Nube when the local license is invalid', async () => {
    act(() => setStoreState({
      role: 'admin',
      settings: true,
      licenseDetails: {
        license_key: 'license-fixture',
        valid: false,
        features: DEFAULT_LICENSE_FEATURES
      }
    }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tab', { name: 'Información' })).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
  });

  it('hides the Free discovery tab offline and revalidates the plan after reconnecting', async () => {
    act(() => setStoreState({ role: 'admin', settings: true }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('tab', { name: 'Lanzo Nube' })).toBeInTheDocument();

    act(() => window.dispatchEvent(new Event('offline')));
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();

    act(() => window.dispatchEvent(new Event('online')));
    expect(await screen.findByRole('tab', { name: 'Lanzo Nube' })).toBeInTheDocument();
    expect(getEcommercePortal).toHaveBeenCalledTimes(2);
  });

  it('does not show Lanzo Nube after portal authorization fails offline', async () => {
    getEcommercePortal.mockResolvedValue({
      success: false,
      message: 'Necesitas conexion a internet para configurar el portal online.'
    });
    act(() => setStoreState({ role: 'admin', settings: true }));
    render(<EcommercePortalSettings />);

    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
  });

  it('allows staff with settings and ecommerce permissions', async () => {
    act(() => setStoreState({ role: 'staff', settings: true, ecommerce: true }));

    render(<EcommercePortalSettings />);

    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Datos visibles para tus clientes')).not.toBeNull();
    expect(screen.queryByText('Solo el propietario o dispositivo administrador puede configurar el portal online.')).toBeNull();
    expect(screen.queryByText('No tienes permiso para administrar el portal online.')).toBeNull();
  });

  it('blocks staff without ecommerce and does not call administrative RPCs', () => {
    act(() => setStoreState({ role: 'staff', settings: true, ecommerce: false }));

    render(<EcommercePortalSettings />);

    expect(screen.getByText('No tienes permiso para administrar el portal online.')).not.toBeNull();
    expectNoAdminRpcCalls();
  });

  it('blocks staff without settings and does not call administrative RPCs', () => {
    act(() => setStoreState({ role: 'staff', settings: false, ecommerce: true }));

    render(<EcommercePortalSettings />);

    expect(screen.getByText('No tienes permiso para administrar el portal online.')).not.toBeNull();
    expectNoAdminRpcCalls();
  });

  it('waits for staff state restoration and loads without a manual reload', async () => {
    act(() => setStoreState({
      role: null,
      initializing: true,
      licenseDetails: null
    }));

    render(<EcommercePortalSettings />);

    expect(screen.getByText('Cargando portal online...')).not.toBeNull();
    expect(screen.queryByText('No tienes permiso para administrar el portal online.')).toBeNull();
    expectNoAdminRpcCalls();

    act(() => setStoreState({
      role: 'staff',
      settings: true,
      ecommerce: true,
      initializing: false
    }));

    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Datos visibles para tus clientes')).not.toBeNull();
    expect(screen.queryByText('No tienes permiso para administrar el portal online.')).toBeNull();
  });

  it('reacts to visual permission revocation without issuing new RPCs', async () => {
    act(() => setStoreState({ role: 'staff', settings: true, ecommerce: true }));

    render(<EcommercePortalSettings />);

    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Datos visibles para tus clientes')).not.toBeNull();

    act(() => setStoreState({ role: 'staff', settings: true, ecommerce: false }));

    expect(await screen.findByText('No tienes permiso para administrar el portal online.')).not.toBeNull();
    expect(screen.queryByText('Datos visibles para tus clientes')).toBeNull();
    expect(getEcommercePortal).toHaveBeenCalledTimes(1);
    expect(listPublishedProducts).not.toHaveBeenCalled();
    expect(saveEcommercePortal).not.toHaveBeenCalled();
    expect(savePublishedProduct).not.toHaveBeenCalled();
    expect(setProductPublished).not.toHaveBeenCalled();
  });
});

describe('EcommercePortalSettings image intent payloads', () => {
  const proFeatures = {
    customSlug: true,
    deliveryPickupSettings: 'advanced',
    cloudCatalogSource: true,
    maxPublishedProducts: -1,
    brandingCustomization: 'advanced',
    layoutCustomization: 'advanced',
    stockVisibility: true
  };
  const existingPortal = {
    id: 'portal-fixture',
    name: 'Negocio de prueba',
    slug: 'negocio-prueba',
    status: 'draft',
    whatsappPhone: '529610000000',
    contactEmail: 'contacto@example.com',
    address: 'Calle pública 1, Centro, Comitán de Domínguez, Chiapas, C.P. 30000',
    addressStreet: 'Calle pública 1',
    addressNeighborhood: 'Centro',
    addressMunicipality: 'Comitán de Domínguez',
    addressState: 'Chiapas',
    addressPostalCode: '30000',
    pickupEnabled: true,
    deliveryEnabled: false,
    minOrderTotal: 0,
    logoUrl: 'https://cdn.example/logo-existing.png',
    coverImageUrl: 'https://cdn.example/cover-existing.png',
    templateCode: 'showcase',
    theme: {}
  };

  beforeEach(() => {
    vi.clearAllMocks();
    act(() => setStoreState({ role: 'admin', settings: true }));
    listPublishedProducts.mockResolvedValue({ success: true, products: [] });
  });

  afterEach(() => cleanup());

  const renderExistingProPortal = () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: proFeatures
    });
    saveEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: proFeatures
    });
    return render(<EcommercePortalSettings />);
  };

  const renderNewProPortal = () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: null,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: proFeatures
    });
    saveEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: proFeatures
    });
    return render(<EcommercePortalSettings />);
  };

  const renderExistingFreePortal = () => {
    const freeFeatures = {
      customSlug: false,
      deliveryPickupSettings: 'basic',
      cloudCatalogSource: false,
      maxPublishedProducts: 10
    };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'free_trial', name: 'Plan Free' },
      features: freeFeatures
    });
    saveEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'free_trial', name: 'Plan Free' },
      features: freeFeatures
    });
    return render(<EcommercePortalSettings />);
  };

  const saveNewProPortal = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Crear tienda' }));
  };

  it('mounts the unified Pro builder with the current portal and license', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(screen.getAllByRole('tab')).toHaveLength(4);
    expect(screen.queryByRole('tab', { name: 'Lanzo Nube' })).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Información' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByTestId('site-builder')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.getByTestId('site-builder')).toHaveTextContent('Editor visual del borrador');
    expect(screen.getByTestId('builder-portal')).toHaveTextContent('portal-fixture');
    expect(screen.getByTestId('builder-license')).toHaveTextContent('license-fixture');
    expect(screen.getByTestId('builder-plan')).toHaveTextContent('true');
    expect(screen.queryByText('Personaliza tu tienda y crea una experiencia única')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Conocer Lanzo Nube' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Guardar identidad visual' })).toBeNull();
    expect(screen.queryByText('Identidad visual')).toBeNull();
  });

  it('does not use saveEcommercePortal while navigating through Pro design', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.getByTestId('site-builder')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Información' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(saveEcommercePortal).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Guardar identidad visual' })).toBeNull();
  });

  it('preserves pending Pro Information changes across a design tab round trip', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('contacto@example.com'), { target: { value: 'pendiente@example.com' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Información' }));
    expect(screen.getByDisplayValue('pendiente@example.com')).toBeInTheDocument();
    expect(saveEcommercePortal).not.toHaveBeenCalled();
  });

  it('saves Pro Information without transporting document-v2 branding fields', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('contacto@example.com'), { target: { value: 'ventas@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(saveEcommercePortal.mock.calls[0][0]).toMatchObject({ contactEmail: 'ventas@example.com' });
    ['templateCode', 'theme', 'logoUrl', 'coverImageUrl'].forEach((field) => expect(saveEcommercePortal.mock.calls[0][0]).not.toHaveProperty(field));
  });

  it('does not ask Settings to persist the Pro builder draft', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.getByTestId('site-builder')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar borrador' })).toBeNull();
    expect(saveEcommercePortal).not.toHaveBeenCalled();
  });

  it('opens on business information and keeps the catalog one tap away', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('tab', { name: 'Información' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByDisplayValue('Negocio de prueba')).toBeNull(); // Protected name is stored, not displayed.
    expect(screen.getByDisplayValue('529610000000')).not.toBeNull();
    expect(screen.getByDisplayValue('contacto@example.com')).not.toBeNull();
    expect(screen.getByDisplayValue('Calle pública 1')).not.toBeNull();
    expect(screen.getByDisplayValue('Centro')).not.toBeNull();
    expect(screen.getByDisplayValue('Comitán de Domínguez')).not.toBeNull();
    expect(screen.getByDisplayValue('Chiapas')).not.toBeNull();
    expect(screen.getByDisplayValue('30000')).not.toBeNull();
    expect(screen.queryByText('Tu tienda sencilla para compartir por WhatsApp')).toBeNull();
    expect(screen.queryByText(/Lanzo Nube incluye catalogo ilimitado/i)).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Compartir' })).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Catálogo' }));

    expect(screen.getByPlaceholderText('Buscar productos')).not.toBeNull();
    expect(screen.queryByText('Datos visibles para tus clientes')).toBeNull();
  });

  it('blocks publication until WhatsApp and the pickup address are complete', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: {
        ...existingPortal,
        whatsappPhone: null,
        address: null,
        addressStreet: null,
        addressNeighborhood: null,
        addressMunicipality: null,
        addressState: null,
        addressPostalCode: null
      },
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: proFeatures
    });

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    expect(screen.getByText('Completa los datos para publicar')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Publicar portal' })).toBeDisabled();
  });

  it('saves the public contact email from the information workspace', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByDisplayValue('contacto@example.com'), {
      target: { value: 'VENTAS@EXAMPLE.COM' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(saveEcommercePortal.mock.calls[0][0]).toMatchObject({
      name: 'Negocio de prueba',
      whatsappPhone: '529610000000',
      contactEmail: 'ventas@example.com',
      addressStreet: 'Calle pública 1',
      addressNeighborhood: 'Centro',
      addressMunicipality: 'Comitán de Domínguez',
      addressState: 'Chiapas',
      addressPostalCode: '30000'
    });
  });

  it('accepts S/N for street and neighborhood when the rest of the address is complete', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByDisplayValue('Calle pública 1'), {
      target: { value: 'S/N' }
    });
    fireEvent.change(screen.getByDisplayValue('Centro'), {
      target: { value: 's/n' }
    });
    expect(screen.getByRole('button', { name: 'Publicar portal' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(saveEcommercePortal.mock.calls[0][0]).toMatchObject({
      status: 'draft',
      addressStreet: 'S/N',
      addressNeighborhood: 's/n',
      addressMunicipality: 'Comitán de Domínguez',
      addressState: 'Chiapas',
      addressPostalCode: '30000'
    });
  });

  it('omits untouched image fields when creating a portal', async () => {
    renderNewProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    saveNewProPortal();

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    const payload = saveEcommercePortal.mock.calls[0][0];
    expect(payload).not.toHaveProperty('logoUrl');
    expect(payload).not.toHaveProperty('coverImageUrl');
  });

  it('shows a compact design hint for Free without mounting the Pro builder', async () => {
    const syncStatus = vi.spyOn(ecommerceCatalogSyncService, 'getStatus');
    renderExistingFreePortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));

    expect(screen.getByText('Diseño de tu tienda')).toBeInTheDocument();
    expect(screen.getByText('Tu tienda utiliza las opciones de presentación disponibles en tu plan.')).toBeInTheDocument();
    expect(screen.getByText('El constructor visual avanzado está disponible con Lanzo Nube.')).toBeInTheDocument();
    expect(screen.queryByText('Personaliza tu tienda y crea una experiencia única')).not.toBeInTheDocument();
    expect(screen.queryByTestId('site-builder')).toBeNull();
    expect(syncStatus).not.toHaveBeenCalled();
    expect(screen.queryByText('Personalización Portal PRO')).not.toBeInTheDocument();
    expect(screen.queryByText('Identidad visual')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar diseño' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver beneficios' })).toBeInTheDocument();
    syncStatus.mockRestore();
  });

  it('does not treat catalog sync entitlement as permission to load the site builder', async () => {
    const partialFreeFeatures = {
      customSlug: false,
      deliveryPickupSettings: 'basic',
      maxPublishedProducts: 2,
      cloudCatalogSource: true,
      brandingCustomization: 'basic',
      layoutCustomization: 'template_only'
    };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'free_trial', name: 'Plan Free' },
      features: partialFreeFeatures
    });
    listPublishedProducts.mockResolvedValue({ success: true, products: [] });

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));

    expect(screen.getByText('El constructor visual avanzado está disponible con Lanzo Nube.')).toBeInTheDocument();
    expect(screen.queryByTestId('site-builder')).toBeNull();
  });

  it('uses the license product limit and keeps existing product actions available at the limit', async () => {
    const freeFeatures = {
      customSlug: false,
      deliveryPickupSettings: 'basic',
      maxPublishedProducts: 2,
      cloudCatalogSource: false,
      brandingCustomization: 'basic',
      layoutCustomization: 'template_only'
    };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'free_trial', name: 'Plan Free' },
      features: freeFeatures
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [
        { id: 'published-1', localProductRef: 'local-1', publicName: 'Producto uno', price: 10, isPublished: true, isAvailable: true },
        { id: 'published-2', localProductRef: 'local-2', publicName: 'Producto dos', price: 20, isPublished: true, isAvailable: true }
      ]
    });

    render(<EcommercePortalSettings requestedSection="catalog" />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    expect(screen.getByRole('tabpanel', { name: 'Catálogo' })).toHaveAttribute('id', 'ecom-portal-panel-catalog');
    expect(screen.getByText('2 / 2 productos publicados')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publicar producto' })).toBeDisabled();
    expect(screen.getByText('Llegaste al límite de productos publicados de tu plan.')).toBeInTheDocument();
    expect(screen.getByText('Puedes continuar editando o despublicando productos existentes.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Editar Producto uno' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Despublicar Producto uno' })).toBeEnabled();
    expect(screen.queryByText('Haz crecer tu catálogo con Lanzo Nube')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Ver beneficios' })).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Ocultos' }));
    expect(screen.queryByRole('button', { name: 'Editar Producto uno' })).not.toBeInTheDocument();
    expect(screen.getByText('No encontramos productos')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Publicados' }));
    expect(screen.getByRole('button', { name: 'Editar Producto uno' })).toBeEnabled();
    expect(listPublishedProducts).toHaveBeenCalledTimes(1);
  });

  it('lets an admin confirm pharmacy promotion review and then exposes the server-approved share link', async () => {
    const pharmacyPortal = { ...existingPortal, status: 'published' };
    const pharmacyFeatures = { ...proFeatures, productSharing: true };
    const pendingProduct = {
      id: '00000000-0000-4000-8000-000000000002',
      publicName: 'Artículo comercial',
      price: 129,
      currency: 'MXN',
      isPublished: true,
      manualAvailable: true,
      sharePromotionState: 'approval_required',
      sharePromotionRevision: 'fp:reviewed-version-a',
      sharingAvailable: false
    };
    const approvedProduct = {
      ...pendingProduct,
      sharePromotionState: 'approved',
      sharingAvailable: true,
      shareCode: 'Ab12Cd34Ef56Gh',
      shareRevision: '0123456789abcdef01234567'
    };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: pharmacyPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: pharmacyFeatures
    });
    listPublishedProducts
      .mockResolvedValueOnce({ success: true, products: [pendingProduct] })
      .mockResolvedValueOnce({ success: true, products: [approvedProduct] });
    setProductSharePromotionEligibility.mockResolvedValue({ success: true, status: 'approved' });
    render(<><EcommercePortalSettings requestedSection="catalog" /><MessageModal /></>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Catálogo' }));
    await screen.findByText('Artículo comercial');
    fireEvent.click(screen.getByText('Más detalles de este producto'));
    expect(screen.getByText('La revisión publicitaria de este producto está pendiente.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' }));
    expect(screen.getByRole('alertdialog', { name: 'Confirmar revisión publicitaria' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancelar' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' })).toBeDisabled();
    expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' })).toBeEnabled());
    expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión', exact: true }));
    await waitFor(() => expect(setProductSharePromotionEligibility).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000002', true, 'fp:reviewed-version-a', expect.any(Function)
    ));
    await waitFor(() => expect(listPublishedProducts).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.querySelector('.product-share-menu')).toBeInTheDocument());
    const chat = document.querySelector('.product-share-menu a[href^="https://wa.me/"]');
    expect(new URL(chat.href).searchParams.get('text')).toContain('nuestra tienda en línea');
    expect(setProductSharePromotionEligibility).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Comparte productos individuales con enlaces directos a tu tienda.')).not.toBeInTheDocument();
  });

  it('refreshes a stale promotion review and asks the admin to review the current listing', async () => {
    const pharmacyPortal = { ...existingPortal, status: 'published' };
    const pharmacyFeatures = { ...proFeatures, productSharing: true };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: pharmacyPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: pharmacyFeatures
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{
        id: '00000000-0000-4000-8000-000000000002',
        publicName: 'Artículo comercial',
        price: 129,
        currency: 'MXN',
        isPublished: true,
        manualAvailable: true,
        sharePromotionState: 'approval_required',
        sharePromotionRevision: 'fp:reviewed-version-a',
        sharingAvailable: false
      }]
    });
    setProductSharePromotionEligibility.mockResolvedValue({
      success: false,
      code: 'ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE',
      message: 'La ficha cambió desde la última carga. Actualiza y revisa nuevamente antes de confirmar.'
    });
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'stale-review-toast');

    render(<><EcommercePortalSettings requestedSection="catalog" /><MessageModal /></>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Catálogo' }));
    await screen.findByText('Artículo comercial');
    fireEvent.click(screen.getByText('Más detalles de este producto'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión', exact: true }));

    await waitFor(() => expect(listPublishedProducts).toHaveBeenCalledTimes(2));
    expect(setProductSharePromotionEligibility).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000002', true, 'fp:reviewed-version-a', expect.any(Function)
    );
    expect(toastError).toHaveBeenCalledWith(
      'La ficha cambió desde que la abriste. Actualiza y revisa nuevamente antes de confirmar.'
    );
    expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();
    toastError.mockRestore();
  });

  it('shows a rejected review without exposing sharing or silently retrying', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: { ...existingPortal, status: 'published' },
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: { ...proFeatures, productSharing: true }
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{
        id: '00000000-0000-4000-8000-000000000002',
        publicName: 'Artículo comercial',
        price: 129, currency: 'MXN', isPublished: true, manualAvailable: true,
        sharePromotionState: 'approval_required', sharePromotionRevision: 'fp:reviewed-version-a',
        sharingAvailable: false
      }]
    });
    setProductSharePromotionEligibility.mockResolvedValue({ success: false, message: 'No se pudo confirmar la revisión.' });
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'review-error');
    try {
      render(<><EcommercePortalSettings requestedSection="catalog" /><MessageModal /></>);
      await screen.findByText('Artículo comercial');
      fireEvent.click(screen.getByText('Más detalles de este producto'));
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' }));
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión', exact: true }));
      await waitFor(() => expect(toastError).toHaveBeenCalledWith('No se pudo confirmar la revisión.'));
      expect(setProductSharePromotionEligibility).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' })).toBeEnabled();
    } finally {
      toastError.mockRestore();
    }
  });

  it('cancels the pending review when the actor changes and sends no mutation', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: { ...existingPortal, status: 'published' },
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: { ...proFeatures, productSharing: true }
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{
        id: '00000000-0000-4000-8000-000000000002',
        publicName: 'Artículo comercial',
        price: 129, currency: 'MXN', isPublished: true, manualAvailable: true,
        sharePromotionState: 'approval_required', sharePromotionRevision: 'fp:reviewed-version-a',
        sharingAvailable: false
      }]
    });
    render(<><EcommercePortalSettings requestedSection="catalog" /><MessageModal /></>);
    await screen.findByText('Artículo comercial');
    fireEvent.click(screen.getByText('Más detalles de este producto'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revisión publicitaria' }));
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    act(() => actorRuntimeController.lock('test_session_switch'));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
  });

  it('revokes an approved product only after explicit in-app confirmation', async () => {
    const approved = {
      id: '00000000-0000-4000-8000-000000000002',
      publicName: 'Artículo comercial', price: 129, currency: 'MXN',
      isPublished: true, manualAvailable: true,
      sharePromotionState: 'approved', sharePromotionRevision: 'fp:reviewed-version-a',
      sharingAvailable: true, shareRevision: '0123456789abcdef01234567'
    };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: { ...existingPortal, status: 'published' },
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: { ...proFeatures, productSharing: true }
    });
    listPublishedProducts
      .mockResolvedValueOnce({ success: true, products: [approved] })
      .mockResolvedValue({ success: true, products: [{ ...approved, sharePromotionState: 'approval_required', sharingAvailable: false }] });
    setProductSharePromotionEligibility.mockResolvedValue({ success: true, status: 'revoked' });
    render(<><EcommercePortalSettings requestedSection="catalog" /><MessageModal /></>);
    await screen.findByText('Artículo comercial');
    fireEvent.click(screen.getByText('Más detalles de este producto'));
    fireEvent.click(screen.getByRole('button', { name: 'Revocar revisión', exact: true }));
    const dialog = screen.getByRole('alertdialog', { name: 'Revocar revisión publicitaria' });
    expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
    fireEvent.click(dialog.querySelector('.btn-confirm'));
    await waitFor(() => expect(setProductSharePromotionEligibility).toHaveBeenCalledWith(
      approved.id, false, null, expect.any(Function)
    ));
    await waitFor(() => expect(document.querySelector('.product-share-menu')).not.toBeInTheDocument());
  });

  it('keeps authorized staff sharing approved products without the pharmacy review or revoke controls', async () => {
    const pharmacyPortal = { ...existingPortal, status: 'published' };
    const pharmacyFeatures = { ...proFeatures, productSharing: true };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: pharmacyPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: pharmacyFeatures
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{
        id: '00000000-0000-4000-8000-000000000002',
        publicName: 'Artículo comercial',
        price: 129,
        currency: 'MXN',
        isPublished: true,
        manualAvailable: true,
        sharePromotionState: 'approved',
        sharingAvailable: true,
        shareCode: 'Ab12Cd34Ef56Gh',
        shareRevision: '0123456789abcdef01234567'
      }]
    });
    act(() => setStoreState({ role: 'staff', settings: true, ecommerce: true }));

    render(<EcommercePortalSettings requestedSection="catalog" />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Catálogo' }));
    await screen.findByText('Artículo comercial');
    expect(document.querySelector('.product-share-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Más detalles de este producto'));
    expect(screen.getByText('La revisión publicitaria está confirmada para esta ficha.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revocar revisión' })).not.toBeInTheDocument();
    expect(setProductSharePromotionEligibility).not.toHaveBeenCalled();
  });

  it('keeps Free design informational and does not save branding without an entitlement', async () => {
    renderExistingFreePortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));

    expect(screen.getByText('Diseño de tu tienda')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ver beneficios' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Guardar diseño' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Set test images' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Ver beneficios' }));
    expect(screen.getByRole('tabpanel', { name: 'Lanzo Nube' })).toBeInTheDocument();
    expect(saveEcommercePortal).not.toHaveBeenCalled();
  });

  it('uses the profile logo only when creating a new portal', async () => {
    act(() => useAppStore.setState({ companyProfile: {
      name: 'Negocio de prueba', logo: 'https://cdn.example/profile-logo.png'
    } }));
    getEcommercePortal.mockResolvedValue({ success: true, portal: null, features: proFeatures });
    saveEcommercePortal.mockResolvedValue({ success: true, portal: existingPortal, features: proFeatures });

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Crear tienda' }));

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(saveEcommercePortal.mock.calls[0][0]).toMatchObject({
      logoUrl: 'https://cdn.example/profile-logo.png'
    });
  });

  it('uploads Pro portal branding only on Save and persists both returned URLs', async () => {
    const brandingFeatures = { ...proFeatures, layoutCustomization: 'template_only' };
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: existingPortal,
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: brandingFeatures
    });
    saveEcommercePortal.mockResolvedValue({
      success: true,
      portal: {
        ...existingPortal,
        logoUrl: 'https://storage.example/logo-new.webp',
        coverImageUrl: 'https://storage.example/cover-new.webp'
      },
      plan: { code: 'pro_monthly', name: 'Lanzo Nube' },
      features: brandingFeatures
    });
    uploadImageFile
      .mockResolvedValueOnce({ publicUrl: 'https://storage.example/logo-new.webp' })
      .mockResolvedValueOnce({ publicUrl: 'https://storage.example/cover-new.webp' });

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(reconcileLocalProductImageUploads).toHaveBeenCalledWith({ licenseKey: 'license-fixture' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Set pending image files' }));
    expect(uploadImageFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Guardar diseño' }));

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(uploadImageFile).toHaveBeenNthCalledWith(1, expect.objectContaining({
      licenseKey: 'license-fixture', purpose: IMAGE_UPLOAD_PURPOSES.BUSINESS_LOGO,
      file: expect.objectContaining({ name: 'logo.png' })
    }));
    expect(uploadImageFile).toHaveBeenNthCalledWith(2, expect.objectContaining({
      licenseKey: 'license-fixture', purpose: IMAGE_UPLOAD_PURPOSES.BUSINESS_COVER,
      file: expect.objectContaining({ name: 'cover.png' })
    }));
    const payload = saveEcommercePortal.mock.calls[0][0];
    expect(payload).toMatchObject({
      logoUrl: 'https://storage.example/logo-new.webp',
      coverImageUrl: 'https://storage.example/cover-new.webp'
    });
    expect(payload.logoUrl).not.toMatch(/^blob:/u);
    expect(payload.coverImageUrl).not.toMatch(/^blob:/u);
    expect(uploadImageFile.mock.invocationCallOrder[1]).toBeLessThan(saveEcommercePortal.mock.invocationCallOrder[0]);
  });

  it('uses RPC PRO features when licenseDetails is stale FREE', async () => {
    act(() => setStoreState({
      role: 'admin',
      settings: true,
      licenseDetails: {
        license_key: 'license-fixture',
        plan_code: 'free_trial',
        features: { ...DEFAULT_LICENSE_FEATURES, ecommerce_custom_slug: false }
      }
    }));
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Slug de la tienda')).not.toBeDisabled();
    expect(screen.getByTestId('ecommerce-general-settings')).toHaveAttribute('data-plan-code', 'pro_monthly');
  });

  it('uses RPC FREE features when licenseDetails is stale PRO', async () => {
    act(() => setStoreState({
      role: 'admin',
      settings: true,
      licenseDetails: {
        license_key: 'license-fixture',
        plan_code: 'pro_monthly',
        features: { ...DEFAULT_LICENSE_FEATURES, ecommerce_custom_slug: true }
      }
    }));
    renderExistingFreePortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Slug de la tienda')).toBeDisabled();
    expect(screen.getByTestId('ecommerce-general-settings')).toHaveAttribute('data-plan-code', 'free_trial');
  });

  it('renders each general control exactly once for PRO and none inside Design', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    ['Slug de la tienda', 'Frase corta', 'Descripción', 'Pedido mínimo', 'Recoger', 'Domicilio']
      .forEach((label) => expect(screen.getAllByLabelText(label)).toHaveLength(1));

    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.queryByText('Frase corta / headline')).toBeNull();
    expect(screen.queryByText('Pedido mínimo')).toBeNull();
    expect(screen.queryByText('Métodos de entrega')).toBeNull();
    expect(screen.queryByLabelText('Slug de la tienda')).toBeNull();
  });

  it('renders each general control exactly once for FREE and removes legacy controls from Design', async () => {
    renderExistingFreePortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    ['Slug de la tienda', 'Frase corta', 'Descripción', 'Pedido mínimo', 'Recoger', 'Domicilio']
      .forEach((label) => expect(screen.getAllByLabelText(label)).toHaveLength(1));

    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    expect(screen.getByText('Diseño de tu tienda')).toBeInTheDocument();
    expect(screen.getByText('El constructor visual avanzado está disponible con Lanzo Nube.')).toBeInTheDocument();
    expect(screen.queryByText('Identidad visual de tu tienda')).not.toBeInTheDocument();
    expect(screen.queryByText('Enlace / slug *')).toBeNull();
    expect(screen.queryByText('Frase corta / headline')).toBeNull();
    expect(screen.queryByText('Descripcion')).toBeNull();
    expect(screen.queryByText('Pedido minimo')).toBeNull();
    expect(screen.queryByText('Metodos de entrega')).toBeNull();
    expect(screen.queryByLabelText('Slug de la tienda')).toBeNull();
  });

  it('saves the complete shared commercial settings payload from PRO Information', async () => {
    renderExistingProPortal();
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));

    fireEvent.change(screen.getByLabelText('Frase corta'), {
      target: { value: 'Headline actualizado' }
    });
    fireEvent.change(screen.getByLabelText('Descripción'), {
      target: { value: 'Descripción actualizada desde Información' }
    });
    fireEvent.change(screen.getByLabelText('Pedido mínimo'), {
      target: { value: '275.50' }
    });
    fireEvent.click(screen.getByLabelText('Recoger'));
    fireEvent.click(screen.getByLabelText('Domicilio'));
    fireEvent.change(screen.getByLabelText('Slug de la tienda'), {
      target: { value: 'negocio-pro-actualizado' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));

    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    expect(saveEcommercePortal.mock.calls[0][0]).toMatchObject({
      headline: 'Headline actualizado',
      description: 'Descripción actualizada desde Información',
      minOrderTotal: 275.5,
      pickupEnabled: false,
      deliveryEnabled: true,
      slug: 'negocio-pro-actualizado'
    });
  });

  it('does not mistake unsaved company-profile contact defaults for persisted portal data', async () => {
    act(() => useAppStore.setState({
      companyProfile: { name: 'Negocio de prueba', phone: '529611111111', email: 'perfil@example.com' }
    }));
    getEcommercePortal.mockResolvedValue({
      success: true,
      portal: { ...existingPortal, whatsappPhone: null, contactEmail: null },
      plan: { code: 'pro_monthly' },
      features: proFeatures
    });
    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    expect(screen.getByPlaceholderText('52 961 000 0000')).toHaveValue('');
    expect(screen.getByPlaceholderText('contacto@negocio.com')).toHaveValue('');
    expect(screen.queryByRole('button', { name: 'Guardar cambios' })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('52 961 000 0000'), {
      target: { value: '529611111111' }
    });
    expect(screen.getByRole('button', { name: 'Guardar cambios' })).toBeEnabled();
    expect(screen.getByLabelText('Estado de la tienda')).toHaveTextContent('Falta un WhatsApp válido');
  });

  it('pauses a published store using confirmed values and preserves a dirty draft for later saving', async () => {
    const published = { ...existingPortal, status: 'published' };
    const paused = { ...published, status: 'paused' };
    getEcommercePortal.mockResolvedValue({
      success: true, portal: published, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    saveEcommercePortal
      .mockResolvedValueOnce({ success: true, portal: paused, features: proFeatures })
      .mockResolvedValueOnce({
        success: true,
        portal: { ...paused, whatsappPhone: '529611234567' },
        features: proFeatures
      });

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('529610000000'), {
      target: { value: '529611234567' }
    });
    expect(screen.getByRole('button', { name: 'Pausar portal' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Pausar portal' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Publicar portal' })).toBeDisabled());
    const pausePayload = saveEcommercePortal.mock.calls[0][0];
    expect(pausePayload).toMatchObject({
      status: 'paused',
      whatsappPhone: '529610000000',
      contactEmail: 'contacto@example.com',
      addressStreet: 'Calle pública 1'
    });
    expect(pausePayload).not.toHaveProperty('logoUrl');
    expect(pausePayload).not.toHaveProperty('coverImageUrl');
    expect(screen.getByDisplayValue('529611234567')).toBeInTheDocument();
    expect(screen.getByLabelText('Estado de la tienda')).toHaveTextContent('Cambios sin guardar');

    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(2));
    expect(saveEcommercePortal.mock.calls[1][0]).toMatchObject({
      status: 'paused',
      whatsappPhone: '529611234567'
    });
  });

  it('keeps the published status and draft after a failed pause request', async () => {
    const published = { ...existingPortal, status: 'published' };
    getEcommercePortal.mockResolvedValue({
      success: true, portal: published, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    saveEcommercePortal.mockRejectedValueOnce(new Error('Sin conexión'));

    render(<EcommercePortalSettings />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('529610000000'), {
      target: { value: '529611234567' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Pausar portal' }));
    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pausar portal' })).toBeEnabled());
    expect(screen.getByDisplayValue('529611234567')).toBeInTheDocument();
    expect(screen.getByLabelText('Estado de la tienda')).toHaveTextContent('Publicado');
  });

  it.each([
    ['published', 'Publicado', 'Sin pendientes detectados'],
    ['paused', 'Pausado', 'No recibe pedidos'],
    ['draft', 'Borrador', 'Aún sin publicar']
  ])('shows persisted health for %s separately from unsaved changes', async (status, label, summary) => {
    const persisted = { ...existingPortal, status };
    getEcommercePortal.mockResolvedValue({
      success: true, portal: persisted, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{ id: 'published-fixture', isPublished: true, businessCapabilityStatus: 'eligible' }]
    });
    render(<EcommercePortalSettings />);
    const health = await screen.findByLabelText('Estado de la tienda');
    expect(health).toHaveTextContent(label);
    expect(health).toHaveTextContent(summary);
    fireEvent.change(screen.getByDisplayValue('529610000000'), {
      target: { value: '123' }
    });
    expect(health).toHaveTextContent('Cambios sin guardar');
    expect(health).toHaveTextContent(summary);
    expect(health).not.toHaveTextContent('Falta un WhatsApp válido');
  });

  it('keeps an actual server-side health issue even when local edits look valid', async () => {
    const persisted = { ...existingPortal, status: 'draft', whatsappPhone: null };
    getEcommercePortal.mockResolvedValue({
      success: true, portal: persisted, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    listPublishedProducts.mockResolvedValue({
      success: true,
      products: [{ id: 'published-fixture', isPublished: true, businessCapabilityStatus: 'eligible' }]
    });
    render(<EcommercePortalSettings />);
    const health = await screen.findByLabelText('Estado de la tienda');
    expect(health).toHaveTextContent('1 aspecto por revisar');
    // A local correction cannot mark the persisted portal as ready.
    fireEvent.change(screen.getByPlaceholderText('52 961 000 0000'), {
      target: { value: '529610000000' }
    });
    expect(health).toHaveTextContent('1 aspecto por revisar');
    expect(health).toHaveTextContent('Falta un WhatsApp válido');
  });

  it('guards exit to Productos and allows internal tab changes without losing the draft', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true, portal: existingPortal, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    useMessageStore.setState({ isOpen: false, message: '', onConfirm: null, options: {} });
    const router = createMemoryRouter([
      { path: '/portal-online', element: (
        <>
          <EcommercePortalSettings />
          <Link to="/productos">Ir a Productos</Link>
          <MessageModal />
        </>
      ) },
      { path: '/productos', element: <div>Productos</div> }
    ], { initialEntries: ['/portal-online'] });
    rtlRender(<RouterProvider router={router} />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('contacto@example.com'), {
      target: { value: 'pendiente@example.com' }
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Información' }));
    expect(screen.getByDisplayValue('pendiente@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Ir a Productos' }));
    expect(await screen.findByText('¿Salir sin guardar?')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/portal-online');
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(screen.getByDisplayValue('pendiente@example.com')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Ir a Productos' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Salir sin guardar' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/productos'));
  });

  it('protects Diseño across tab changes and route changes without blocking saved drafts', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true, portal: existingPortal, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    useMessageStore.setState({ isOpen: false, message: '', onConfirm: null, options: {} });
    const router = createMemoryRouter([
      { path: '/portal-online', element: (
        <>
          <EcommercePortalSettings />
          <Link to="/productos">Ir a Productos</Link>
          <MessageModal />
        </>
      ) },
      { path: '/productos', element: <div>Productos</div> }
    ], { initialEntries: ['/portal-online'] });
    rtlRender(<RouterProvider router={router} />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Diseño' }));
    fireEvent.click(screen.getByRole('button', { name: 'Modificar borrador de prueba' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Catálogo' }));
    expect(await screen.findByText('¿Salir sin guardar?')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Diseño' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));
    expect(screen.getByRole('tabpanel', { name: 'Diseño' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Ir a Productos' }));
    expect(await screen.findByText('¿Salir sin guardar?')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/portal-online');
    fireEvent.click(screen.getByRole('button', { name: 'Continuar editando' }));

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador de prueba' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Catálogo' }));
    expect(screen.getByRole('tabpanel', { name: 'Catálogo' })).toBeInTheDocument();
    expect(screen.queryByText('¿Salir sin guardar?')).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Ir a Productos' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/productos'));
  });

  it('allows leaving without a warning after information is successfully saved', async () => {
    getEcommercePortal.mockResolvedValue({
      success: true, portal: existingPortal, plan: { code: 'pro_monthly' }, features: proFeatures
    });
    saveEcommercePortal.mockResolvedValue({
      success: true,
      portal: { ...existingPortal, contactEmail: 'guardado@example.com' },
      features: proFeatures
    });
    useMessageStore.setState({ isOpen: false, message: '', onConfirm: null, options: {} });
    const router = createMemoryRouter([
      { path: '/portal-online', element: (
        <>
          <EcommercePortalSettings />
          <Link to="/productos">Ir a Productos</Link>
          <MessageModal />
        </>
      ) },
      { path: '/productos', element: <div>Productos</div> }
    ], { initialEntries: ['/portal-online'] });
    rtlRender(<RouterProvider router={router} />);
    await waitFor(() => expect(getEcommercePortal).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByDisplayValue('contacto@example.com'), {
      target: { value: 'guardado@example.com' }
    });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar cambios' }));
    await waitFor(() => expect(saveEcommercePortal).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Guardar cambios' })).toBeNull());
    fireEvent.click(screen.getByRole('link', { name: 'Ir a Productos' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/productos'));
    expect(screen.queryByText('¿Salir sin guardar?')).toBeNull();
  });

});

describe('Portal catálogo: filtros locales sin mutar productos', () => {
  const products = Object.freeze([
    { id: 'p1', publicName: 'Leche', categoryName: 'Lácteos', isPublished: true, syncStatus: 'synced' },
    { id: 'p2', publicName: 'Pan', categoryName: 'Panadería', isPublished: false, syncStatus: 'manual' },
    { id: 'p3', publicName: 'Queso', categoryName: 'Lácteos', isPublished: true, syncStatus: 'error' },
    { id: 'p4', publicName: 'Yogurt', isPublished: true, businessCapabilityStatus: 'requires_review' }
  ]);
  const stockById = new Map([['p1', { status: 'out_of_stock' }]]);

  it('combines search with all, published and hidden filters using only loaded data', () => {
    expect(filterPublicCatalog(products, 'lác', 'all', stockById, false).map((p) => p.id))
      .toEqual(['p1', 'p3']);
    expect(filterPublicCatalog(products, '', 'published', stockById, false).map((p) => p.id))
      .toEqual(['p1', 'p3', 'p4']);
    expect(filterPublicCatalog(products, '', 'hidden', stockById, false).map((p) => p.id))
      .toEqual(['p2']);
    expect(products.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
  });

  it('separates inventory and business attention from PRO synchronization errors', () => {
    expect(filterPublicCatalog(products, '', 'attention', stockById, false).map((p) => p.id))
      .toEqual(['p1', 'p4']);
    expect(filterPublicCatalog(products, '', 'attention', stockById, true).map((p) => p.id))
      .toEqual(['p1', 'p3', 'p4']);
  });
});
