// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultEcommerceSiteDocument } from '../../../utils/ecommerceSiteDocument';
import { getAdminUpdateDraftBlockReason } from '../../../pwa/adminUpdateSafety';
import EcommerceSiteBuilderFoundation from '../EcommerceSiteBuilderFoundation';

const mocks = vi.hoisted(() => ({
  getSiteBuilderState: vi.fn(), listSiteVersions: vi.fn(), saveSiteDraft: vi.fn(),
  publishSiteDraft: vi.fn(), restoreSiteVersion: vi.fn(), deleteSiteVersion: vi.fn(),
  uploadImageFile: vi.fn(), createEcommerceSiteBuilderOperation: vi.fn(),
  actorRuntimeController: { getState: vi.fn(), subscribe: vi.fn() },
  actorListeners: new Set(), actorState: null, authorityValid: true,
  error: vi.fn(), success: vi.fn()
}));

vi.mock('../../../services/ecommerce/ecommerceSiteBuilderService', () => mocks);
vi.mock('../../../services/storage/imageUploadService', () => ({
  IMAGE_UPLOAD_PURPOSES: { BUSINESS_LOGO: 'business-logo', BUSINESS_COVER: 'business-cover' },
  uploadImageFile: mocks.uploadImageFile
}));
vi.mock('../../../services/ecommerce/ecommerceSiteBuilderActorContext', () => ({
  getEcommerceSiteBuilderAuthorityFingerprint: vi.fn(async () => 'authority-scope-fixture')
}));
vi.mock('../../../services/auth/actorRuntimeController', () => ({ actorRuntimeController: mocks.actorRuntimeController }));
vi.mock('react-hot-toast', () => ({ toast: { error: mocks.error, success: mocks.success } }));
vi.mock('../site/EcommerceSiteRenderer', () => ({ default: ({ siteDocument }) => <output data-testid="preview">{JSON.stringify(siteDocument)}</output> }));
vi.mock('../site-builder/EcommerceSiteBuilderPreviewModal', () => ({
  default: ({ document, portal, onClose }) => <section role="dialog" aria-label="Vista previa del portal"><button type="button" onClick={() => undefined}>Móvil</button><button type="button" onClick={onClose}>Cerrar vista previa</button><output data-testid="preview">{JSON.stringify({ document, portal })}</output></section>
}));

const document = createDefaultEcommerceSiteDocument();
const builder = (overrides = {}) => ({
  success: true,
  portal: { id: 'portal-1' },
  draft: { document, revision: 4, documentMode: 'default' },
  published: { versionId: 'version-1', versionNumber: 1 },
  hasUnpublishedChanges: false,
  ...overrides
});
const portal = { id: 'portal-1', name: 'Tienda', slug: 'tienda', templateCode: 'classic', pickupEnabled: true, deliveryEnabled: false };
const openSection = (name) => {
  const summary = screen.getByText(name, { selector: 'strong' }).closest('summary');
  if (!summary.closest('details').open) fireEvent.click(summary);
};
const densityChoice = (label) => {
  openSection('Presentación del catálogo');
  return screen.getByRole('button', { name: label, exact: true });
};
const resetChoice = () => {
  openSection('Estructura de la tienda');
  return screen.getByRole('button', { name: 'Restablecer diseño base' });
};
const openPreview = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Vista previa' }));
  return screen.getByTestId('preview');
};
const selectBrandingImage = async (slot, file) => {
  openSection('Identidad visual');
  const input = screen.getAllByLabelText('Cambiar')[slot];
  fireEvent.change(input, { target: { files: [file] } });
  expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeDisabled();
  await waitFor(() => expect(screen.getByText('Cambios locales pendientes')).toBeTruthy());
  return file;
};
const deferred = () => {
  let resolve;
  const promise = new Promise((next) => { resolve = next; });
  return { promise, resolve };
};
const changeActor = (nextActor) => {
  mocks.actorState = nextActor;
  mocks.actorListeners.forEach((listener) => listener(nextActor));
};

describe('EcommerceSiteBuilderFoundation', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  beforeEach(() => {
    vi.clearAllMocks();
    const NativeURL = globalThis.URL;
    let previewId = 0;
    const TestURL = class extends NativeURL {};
    TestURL.createObjectURL = vi.fn(() => `blob:preview-${++previewId}`);
    TestURL.revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', TestURL);
    mocks.actorState = {
      status: 'granted', actorType: 'admin', actorKey: 'admin:owner-a', actorId: 'owner-a',
      sessionId: 'session-a', generation: 1, deviceRef: 'device-a',
      tenant: { opaqueId: 'tenant-a', generation: 1 }, permissions: ['*']
    };
    mocks.actorListeners.clear();
    mocks.authorityValid = true;
    mocks.actorRuntimeController.getState.mockImplementation(() => mocks.actorState);
    mocks.actorRuntimeController.subscribe.mockImplementation((listener) => {
      mocks.actorListeners.add(listener);
      return () => mocks.actorListeners.delete(listener);
    });
    mocks.createEcommerceSiteBuilderOperation.mockImplementation(async ({ licenseKey, portalId, assertCurrent }) => {
      const scope = `scope:${licenseKey}:${portalId}`;
      const assertOperationCurrent = () => {
        if (!mocks.authorityValid) throw Object.assign(new Error('ACTOR_CONTEXT_STALE'), { code: 'ACTOR_CONTEXT_STALE' });
        assertCurrent?.();
      };
      const request = async (method, ...args) => {
        assertOperationCurrent();
        const result = await mocks[method](...args);
        assertOperationCurrent();
        return result;
      };
      return {
        authorityFingerprint: scope,
        assertCurrent: assertOperationCurrent,
        getSiteBuilderState: () => request('getSiteBuilderState'),
        listSiteVersions: (...args) => request('listSiteVersions', ...args),
        saveSiteDraft: (...args) => request('saveSiteDraft', ...args),
        publishSiteDraft: (...args) => request('publishSiteDraft', ...args),
        restoreSiteVersion: (...args) => request('restoreSiteVersion', ...args),
        deleteSiteVersion: (...args) => request('deleteSiteVersion', ...args),
        uploadImageFile: async (...args) => {
          assertOperationCurrent();
          const result = await mocks.uploadImageFile(...args);
          assertOperationCurrent();
          return { ...result, authorityFingerprint: scope };
        }
      };
    });
    mocks.getSiteBuilderState.mockResolvedValue(builder());
    mocks.listSiteVersions.mockImplementation(({ offset = 0 } = {}) => Promise.resolve({ success: true, versions: offset === 0 ? [{ id: 'version-1', versionNumber: 1, createdAt: '2026-07-21T12:00:00Z', documentMode: 'default' }] : [{ id: 'version-2', versionNumber: 2 }], hasMore: offset === 0 }));
    mocks.saveSiteDraft.mockImplementation(({ document: next }) => {
      const confirmed = builder({ draft: { document: next, revision: 5, documentMode: 'custom' }, hasUnpublishedChanges: true });
      mocks.getSiteBuilderState.mockResolvedValue(confirmed);
      return Promise.resolve({ success: true, draft: { document: next, revision: 5, documentMode: 'custom' } });
    });
    mocks.uploadImageFile.mockImplementation(async ({ purpose }) => ({
      purpose,
      publicUrl: `https://cdn.example/${purpose}.webp`
    }));
    mocks.publishSiteDraft.mockResolvedValue({ success: true, idempotent: false });
    mocks.restoreSiteVersion.mockResolvedValue({ success: true });
    mocks.deleteSiteVersion.mockResolvedValue({ success: true });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('does not call protected RPCs for Free and loads state plus real history for Pro', async () => {
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro={false} portal={portal} />);
    expect(mocks.getSiteBuilderState).not.toHaveBeenCalled();
    rerender(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Restaurar v1');
    openSection('Historial de versiones');
    expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(1);
    expect(mocks.listSiteVersions).toHaveBeenCalledWith({ limit: 20, offset: 0 });
    expect(screen.queryByTestId('preview')).toBeNull();
    expect(screen.getByRole('button', { name: 'Vista previa' })).toHaveAttribute('aria-haspopup', 'dialog');
    expect(openPreview()).toHaveTextContent('header-main');
  });

  it('updates controls and preview locally, separates indicators, and reverts cleanly without saving', async () => {
    mocks.getSiteBuilderState.mockResolvedValue(builder({ hasUnpublishedChanges: true }));
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Borrador guardado sin publicar');
    fireEvent.click(densityChoice('Compacta'));
    expect(screen.getByText('Cambios locales pendientes')).toBeTruthy();
    expect(openPreview()).toHaveTextContent('"density":"compact"');
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Cómoda'));
    expect(screen.queryByText('Cambios locales pendientes')).toBeNull();
    expect(screen.getByText('Borrador guardado sin publicar')).toBeTruthy();
  });

  it('keeps a hydrated non-default appearance stable', async () => {
    const remoteDocument = createDefaultEcommerceSiteDocument({
      templateCode: 'showcase',
      theme: { primaryColor: '#112233', secondaryColor: '#445566', cornerStyle: 'soft', fontStyle: 'editorial' },
      logoUrl: 'https://cdn.example/logo.png',
      coverImageUrl: 'https://cdn.example/cover.png'
    });
    mocks.getSiteBuilderState.mockResolvedValue(builder({ draft: { document: remoteDocument, revision: 4, documentMode: 'custom' } }));

    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);

    await screen.findByRole('button', { name: 'Vista previa' });
    openPreview();
    await waitFor(() => expect(screen.getByTestId('preview')).toHaveTextContent('"templateCode":"showcase"'));
    expect(screen.getByTestId('preview')).toHaveTextContent('"logoUrl":"https://cdn.example/logo.png"');
    expect(screen.getByText('Guardar borrador')).toBeDisabled();
  });

  it('tracks a logo selection as a local change without uploading until draft save', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByRole('button', { name: 'Guardar borrador' });
    const file = await selectBrandingImage(0, new File(['logo-pixels'], 'logo.png', { type: 'image/png' }));

    expect(openPreview()).toHaveTextContent('blob:preview-1');
    expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeDisabled();
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.uploadImageFile).toHaveBeenCalledWith({ file, purpose: 'business-logo' });
    const saved = mocks.saveSiteDraft.mock.calls[0][0];
    expect(saved.expectedRevision).toBe(4);
    expect(saved.document.global.appearance.branding.logoUrl).toBe('https://cdn.example/business-logo.webp');
    expect(saved.document.global.appearance.branding.coverImageUrl).toBeNull();
    expect(JSON.stringify(saved.document)).not.toMatch(/blob:|data:|File|token|credential/i);
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Borrador guardado sin publicar')).toBeTruthy());
  });

  it('keeps a cover selection independent from the logo and saves it with the cover purpose', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    const file = await selectBrandingImage(1, new File(['cover-pixels'], 'cover.webp', { type: 'image/webp' }));

    expect(openPreview()).toHaveTextContent('blob:preview-1');
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.uploadImageFile).toHaveBeenCalledWith({ file, purpose: 'business-cover' });
    expect(mocks.saveSiteDraft.mock.calls[0][0].document.global.appearance.branding).toEqual({
      logoUrl: null,
      coverImageUrl: 'https://cdn.example/business-cover.webp'
    });
  });

  it('saves both images, then publishes only the confirmed draft revision', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    const logo = await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    const cover = await selectBrandingImage(1, new File(['cover'], 'cover.png', { type: 'image/png' }));
    expect(openPreview()).toHaveTextContent('blob:preview-1');
    expect(openPreview()).toHaveTextContent('blob:preview-2');
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.uploadImageFile).toHaveBeenNthCalledWith(1, {
      file: logo, purpose: 'business-logo'
    });
    expect(mocks.uploadImageFile).toHaveBeenNthCalledWith(2, {
      file: cover, purpose: 'business-cover'
    });
    expect(mocks.saveSiteDraft.mock.calls[0][0].document.global.appearance.branding).toEqual({
      logoUrl: 'https://cdn.example/business-logo.webp',
      coverImageUrl: 'https://cdn.example/business-cover.webp'
    });
    await waitFor(() => expect(screen.getByText('Publicar diseño')).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Publicar diseño' }));
    await waitFor(() => expect(mocks.publishSiteDraft).toHaveBeenCalledWith({ expectedRevision: 5 }));
    expect(mocks.publishSiteDraft).toHaveBeenCalledTimes(1);
  });

  it('preserves pending images while changing theme, template, and structure', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    openSection('Plantilla');
    fireEvent.click(screen.getAllByRole('button', { name: /Escaparate/ })[0]);
    openSection('Identidad visual');
    fireEvent.change(screen.getByRole('textbox', { name: 'Hexadecimal principal' }), { target: { value: '#123456' } });
    fireEvent.click(densityChoice('Compacta'));

    const preview = openPreview();
    expect(preview).toHaveTextContent('blob:preview-1');
    expect(preview).toHaveTextContent('"templateCode":"showcase"');
    expect(preview).toHaveTextContent('"primaryColor":"#123456"');
    expect(preview).toHaveTextContent('"density":"compact"');
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeDisabled();
  });

  it('keeps explicit unlink intent for one image without changing the other', async () => {
    const withBranding = createDefaultEcommerceSiteDocument({
      logoUrl: 'https://cdn.example/logo-before.png',
      coverImageUrl: 'https://cdn.example/cover-before.png'
    });
    mocks.getSiteBuilderState.mockResolvedValue(builder({ draft: { document: withBranding, revision: 4 } }));
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    openSection('Identidad visual');
    const unlinkButtons = await screen.findAllByRole('button', { name: 'Desvincular' });
    fireEvent.click(unlinkButtons[0]);
    expect(openPreview()).toHaveTextContent('"logoUrl":null');
    expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeEnabled();
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.saveSiteDraft.mock.calls[0][0].document.global.appearance.branding).toEqual({
      logoUrl: null,
      coverImageUrl: 'https://cdn.example/cover-before.png'
    });
  });

  it('reuses an uploaded logo after the cover transfer fails and succeeds on retry', async () => {
    let coverAttempts = 0;
    mocks.uploadImageFile.mockImplementation(async ({ purpose }) => {
      if (purpose === 'business-cover' && ++coverAttempts === 1) throw new Error('La portada no se pudo transferir.');
      return { purpose, publicUrl: `https://cdn.example/${purpose}.webp` };
    });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    await selectBrandingImage(1, new File(['cover'], 'cover.png', { type: 'image/png' }));

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await screen.findByText('Error recuperable');
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(mocks.uploadImageFile.mock.calls.filter(([input]) => input.purpose === 'business-logo')).toHaveLength(1);
    expect(mocks.uploadImageFile.mock.calls.filter(([input]) => input.purpose === 'business-cover')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.uploadImageFile.mock.calls.filter(([input]) => input.purpose === 'business-logo')).toHaveLength(1);
    expect(mocks.uploadImageFile.mock.calls.filter(([input]) => input.purpose === 'business-cover')).toHaveLength(2);
  });

  it('reuses successful transfers after draft persistence fails', async () => {
    mocks.saveSiteDraft
      .mockImplementationOnce(async () => ({ success: false, code: 'ECOMMERCE_SITE_SAVE_FAILED', message: 'No se pudo guardar.' }))
      .mockImplementationOnce(async ({ document: next }) => {
        mocks.getSiteBuilderState.mockResolvedValue(builder({ draft: { document: next, revision: 5 }, hasUnpublishedChanges: true }));
        return { success: true, draft: { document: next, revision: 5 } };
      });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await screen.findByText('Error recuperable');
    expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1);
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(2));
    expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1);
  });

  it('clears the old editor when the actor changes during a transfer and sends no draft RPC', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    await selectBrandingImage(1, new File(['cover'], 'cover.png', { type: 'image/png' }));
    mocks.uploadImageFile.mockImplementationOnce(async ({ purpose }) => {
      const nextActor = {
        ...mocks.actorState,
        actorKey: 'admin:owner-b', actorId: 'owner-b', sessionId: 'session-b', generation: 2
      };
      changeActor(nextActor);
      return { purpose, publicUrl: 'https://cdn.example/business-logo.webp' };
    });

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(2));
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('blob:preview-1')).toBeNull();
    expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeDisabled();
  });

  it('ignores an upload response after the portal context changes', async () => {
    const upload = deferred();
    mocks.uploadImageFile.mockReturnValue(upload.promise);
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1));

    mocks.getSiteBuilderState.mockResolvedValueOnce(builder({ portal: { id: 'portal-2' } }));
    rerender(<EcommerceSiteBuilderFoundation isPro portal={{ ...portal, id: 'portal-2' }} />);
    upload.resolve({ purpose: 'business-logo', publicUrl: 'https://cdn.example/business-logo.webp' });
    await waitFor(() => expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(2));
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeDisabled();
  });

  it('invalidates the previous document when a portal load fails and restores access only after retry confirmation', async () => {
    mocks.getSiteBuilderState
      .mockResolvedValueOnce(builder())
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_ADMIN_NETWORK_ERROR', message: 'La carga del portal falló.' })
      .mockResolvedValueOnce(builder({ portal: { id: 'portal-2' }, draft: { document, revision: 4, documentMode: 'default' } }));
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByRole('button', { name: 'Guardar borrador' });
    fireEvent.click(densityChoice('Compacta'));

    rerender(<EcommerceSiteBuilderFoundation isPro portal={{ ...portal, id: 'portal-2', name: 'Otra tienda' }} />);
    await screen.findByText('La carga del portal falló.');
    expect(screen.queryByRole('button', { name: 'Publicar diseño' })).toBeNull();
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenLastCalledWith(expect.objectContaining({
      portalId: 'portal-2'
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await screen.findByRole('button', { name: 'Publicar diseño' });
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeEnabled();
    expect(screen.getByText('Revisión del borrador:').parentElement).toHaveTextContent('4');
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenLastCalledWith(expect.objectContaining({
      portalId: 'portal-2'
    }));
  });

  it('invalidates the old license and portal before loading the new authority', async () => {
    mocks.getSiteBuilderState
      .mockResolvedValueOnce(builder())
      .mockResolvedValueOnce({ success: false, code: 'ECOMMERCE_ADMIN_NETWORK_ERROR', message: 'La carga de la licencia falló.' })
      .mockResolvedValueOnce(builder({ portal: { id: 'portal-b' }, draft: { document, revision: 4, documentMode: 'default' } }));
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro portal={portal} licenseKey="license-a" />);
    await screen.findByRole('button', { name: 'Guardar borrador' });
    fireEvent.click(densityChoice('Compacta'));

    rerender(<EcommerceSiteBuilderFoundation
      isPro
      portal={{ ...portal, id: 'portal-b', name: 'Otra tienda' }}
      licenseKey="license-b"
    />);
    await screen.findByText('La carga de la licencia falló.');
    expect(screen.queryByRole('button', { name: 'Publicar diseño' })).toBeNull();
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenLastCalledWith(expect.objectContaining({
      licenseKey: 'license-b',
      portalId: 'portal-b'
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    await screen.findByRole('button', { name: 'Publicar diseño' });
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeEnabled();
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenLastCalledWith(expect.objectContaining({
      licenseKey: 'license-b',
      portalId: 'portal-b'
    }));
  });

  it('ignores a late response from another portal when revisions coincide', async () => {
    const portalOneLoad = deferred();
    const portalTwoLoad = deferred();
    mocks.getSiteBuilderState
      .mockReturnValueOnce(portalOneLoad.promise)
      .mockReturnValueOnce(portalTwoLoad.promise);
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await waitFor(() => expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(1));

    rerender(<EcommerceSiteBuilderFoundation isPro portal={{ ...portal, id: 'portal-2', name: 'Otra tienda' }} />);
    await waitFor(() => expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(2));
    portalTwoLoad.resolve(builder({ portal: { id: 'portal-2', name: 'Otra tienda' }, draft: { document, revision: 4 } }));
    await screen.findByRole('button', { name: 'Vista previa' });
    openPreview();
    expect(screen.getByTestId('preview')).toHaveTextContent('portal-2');

    portalOneLoad.resolve(builder({ portal: { id: 'portal-1', name: 'Tienda anterior' }, draft: { document, revision: 4 } }));
    await waitFor(() => expect(screen.getByTestId('preview')).toHaveTextContent('portal-2'));
    expect(screen.getByTestId('preview')).not.toHaveTextContent('portal-1');
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenNthCalledWith(1, expect.objectContaining({ portalId: 'portal-1' }));
    expect(mocks.createEcommerceSiteBuilderOperation).toHaveBeenNthCalledWith(2, expect.objectContaining({ portalId: 'portal-2' }));
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
  });

  it('blocks duplicate branding saves while an upload is in flight', async () => {
    const upload = deferred();
    mocks.uploadImageFile.mockReturnValue(upload.promise);
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    const saveButton = screen.getByRole('button', { name: 'Guardar borrador' });
    fireEvent.click(saveButton);
    await waitFor(() => expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1));
    expect(saveButton).toBeDisabled();
    fireEvent.click(saveButton);
    expect(mocks.uploadImageFile).toHaveBeenCalledTimes(1);

    upload.resolve({ purpose: 'business-logo', publicUrl: 'https://cdn.example/business-logo.webp' });
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
  });

  it('does not apply a save response or start follow-up reads after the editor unmounts', async () => {
    const save = deferred();
    mocks.saveSiteDraft.mockReturnValue(save.promise);
    const view = render(<EcommerceSiteBuilderFoundation isPro portal={portal} licenseKey="license-a" />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    view.unmount();

    await act(async () => {
      save.resolve({ success: true, draft: { document, revision: 5 } });
      await save.promise;
    });

    expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(1);
    expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1);
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
  });

  it('discards selected files without starting any transfer', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    expect(getAdminUpdateDraftBlockReason()).toBe('Guarda o descarta los cambios del portal antes de actualizar.');
    fireEvent.click(screen.getByRole('button', { name: 'Descartar cambios' }));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeDisabled());
    expect(getAdminUpdateDraftBlockReason()).toBeNull();
    expect(mocks.uploadImageFile).not.toHaveBeenCalled();
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(openPreview()).not.toHaveTextContent('blob:preview-1');
  });

  it('saves exactly the working document and revision, without publishing, then marks it clean', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    fireEvent.click(screen.getByText('Guardar borrador'));
    await waitFor(() => expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.saveSiteDraft).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: 4, document: expect.objectContaining({ global: expect.objectContaining({ density: 'compact' }) }) }));
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Revisión del borrador:').parentElement).toHaveTextContent('5'));
    expect(screen.queryByText('Cambios locales pendientes')).toBeNull();
  });

  it('blocks further editor mutations when the backend revokes actor authorization', async () => {
    mocks.saveSiteDraft.mockResolvedValueOnce({
      success: false,
      code: 'ECOMMERCE_STAFF_SESSION_INVALID',
      message: 'Tu sesión de personal no es válida. Inicia sesión nuevamente.'
    });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} licenseKey="license-a" />);
    await screen.findByRole('button', { name: 'Guardar borrador' });
    fireEvent.click(densityChoice('Compacta'));
    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));

    await screen.findByText(/Las operaciones quedan bloqueadas hasta confirmar una nueva carga/);
    expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Guardar borrador' }));
    expect(mocks.saveSiteDraft).toHaveBeenCalledTimes(1);
  });

  it('keeps local changes on conflict and offers both explicit conflict choices', async () => {
    mocks.saveSiteDraft.mockResolvedValue({ success: false, code: 'ECOMMERCE_SITE_DRAFT_CONFLICT', message: 'El borrador cambió.' });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    fireEvent.click(screen.getByText('Guardar borrador'));
    await screen.findByText(/Conflicto: el borrador cambió en otro dispositivo/i);
    expect(openPreview()).toHaveTextContent('"density":"compact"');
    expect(screen.getByText('Cambios locales pendientes')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Recargar borrador remoto' })).toBeInTheDocument();
  });

  it('disables publication with local changes and publishes once after saving', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Publicar diseño');
    fireEvent.click(densityChoice('Compacta'));
    expect(screen.getByText('Publicar diseño')).toBeDisabled();
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Guardar borrador'));
    await waitFor(() => expect(screen.queryByText('Cambios locales pendientes')).toBeNull());
    const publishButton = screen.getByText('Publicar diseño');
    fireEvent.click(publishButton);
    fireEvent.click(publishButton);
    await waitFor(() => expect(mocks.publishSiteDraft).toHaveBeenCalledTimes(1));
    expect(mocks.success).toHaveBeenCalledWith('Sitio publicado.');
  });

  it('reports idempotent publication with the dedicated message', async () => {
    mocks.publishSiteDraft.mockResolvedValue({ success: true, idempotent: true });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Publicar diseño');
    fireEvent.click(screen.getByText('Publicar diseño'));
    await waitFor(() => expect(mocks.success).toHaveBeenCalledWith('La versión publicada ya está vigente.'));
  });

  it('confirms restoration over local changes, never publishes, and reloads the draft', async () => {
    const restored = createDefaultEcommerceSiteDocument({ templateCode: 'compact' });
    mocks.getSiteBuilderState.mockResolvedValueOnce(builder()).mockResolvedValueOnce(builder({ draft: { document: restored, revision: 5 } }));
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Restaurar v1');
    openSection('Historial de versiones');
    fireEvent.click(densityChoice('Compacta'));
    fireEvent.click(screen.getByText('Restaurar v1'));
    await waitFor(() => expect(window.confirm).toHaveBeenCalled());
    expect(mocks.restoreSiteVersion).toHaveBeenCalledWith('version-1');
    openPreview();
    await waitFor(() => expect(screen.getByTestId('preview')).toHaveTextContent('"layout":"compact"'));
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
  });

  it('permanently deletes only a non-current historical version and refreshes the list', async () => {
    mocks.listSiteVersions.mockResolvedValueOnce({
      success: true,
      versions: [
        { id: 'version-2', versionNumber: 2, createdAt: '2026-07-22T12:00:00Z', documentMode: 'custom' },
        { id: 'version-1', versionNumber: 1, createdAt: '2026-07-21T12:00:00Z', documentMode: 'default' }
      ],
      hasMore: false
    }).mockResolvedValue({ success: true, versions: [{ id: 'version-1', versionNumber: 1 }], hasMore: false });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Eliminar');
    openSection('Historial de versiones');
    fireEvent.click(screen.getByText('Eliminar'));
    await waitFor(() => expect(mocks.deleteSiteVersion).toHaveBeenCalledWith('version-2'));
    expect(mocks.listSiteVersions).toHaveBeenLastCalledWith({ limit: 20, offset: 0 });
    expect(screen.queryByText('Eliminar')).toBeNull();
    expect(mocks.success).toHaveBeenCalledWith('Versión 2 eliminada.');
  });

  it('uses real offsets, keeps viewport out of the document, resets locally, and manages beforeunload', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Ver más');
    openSection('Historial de versiones');
    const before = openPreview().textContent;
    fireEvent.click(screen.getByText('Móvil'));
    expect(screen.getByTestId('preview').textContent).toBe(before);
    fireEvent.click(densityChoice('Compacta'));
    expect(add).toHaveBeenCalledWith('beforeunload', expect.any(Function));
    fireEvent.click(resetChoice());
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Ver más'));
    await waitFor(() => expect(mocks.listSiteVersions).toHaveBeenCalledWith({ limit: 20, offset: 1 }));
    cleanup();
    expect(remove).toHaveBeenCalledWith('beforeunload', expect.any(Function));
  });

  it('preserves local changes across portal projection updates and resets the document template locally', async () => {
    const { rerender } = render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    await selectBrandingImage(0, new File(['logo'], 'logo.png', { type: 'image/png' }));
    rerender(<EcommerceSiteBuilderFoundation isPro portal={{ ...portal, templateCode: 'showcase' }} />);
    rerender(<EcommerceSiteBuilderFoundation isPro portal={{ ...portal, templateCode: 'showcase', logoUrl: 'logo-new.png', theme: { primaryColor: '#112233' } }} />);
    expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Cambios locales pendientes')).toBeTruthy();
    expect(openPreview()).toHaveTextContent('"density":"compact"');
    expect(screen.getByTestId('preview')).toHaveTextContent('blob:preview-1');
    fireEvent.click(resetChoice());
    expect(screen.getByTestId('preview')).toHaveTextContent('"layout":"default"');
    expect(mocks.getSiteBuilderState).toHaveBeenCalledTimes(1);
  });

  it('keeps publication blocked through reconciliation and does not duplicate the mutation', async () => {
    const reconciliation = deferred();
    mocks.getSiteBuilderState.mockResolvedValueOnce(builder()).mockReturnValueOnce(reconciliation.promise);
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    const publishButton = await screen.findByText('Publicar diseño');
    fireEvent.click(publishButton);
    await waitFor(() => expect(mocks.publishSiteDraft).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Publicando…')).toBeTruthy();
    fireEvent.click(publishButton);
    expect(mocks.publishSiteDraft).toHaveBeenCalledTimes(1);
    reconciliation.resolve(builder({ hasUnpublishedChanges: false }));
    await screen.findByText('Publicar diseño');
  });

  it('keeps restoration blocked through reconciliation and does not duplicate the mutation', async () => {
    const reconciliation = deferred();
    mocks.getSiteBuilderState.mockResolvedValueOnce(builder()).mockReturnValueOnce(reconciliation.promise);
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    const restoreButton = await screen.findByText('Restaurar v1');
    openSection('Historial de versiones');
    fireEvent.click(restoreButton);
    await waitFor(() => expect(mocks.restoreSiteVersion).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Restaurando…')).toBeTruthy();
    fireEvent.click(restoreButton);
    expect(mocks.restoreSiteVersion).toHaveBeenCalledTimes(1);
    reconciliation.resolve(builder());
    await screen.findByText('Restaurar v1');
    openSection('Historial de versiones');
  });

  it('keeps local changes while disclosures close and reopen', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    const catalogSummary = screen.getByText('Presentación del catálogo', { selector: 'strong' }).closest('summary');
    fireEvent.click(catalogSummary);
    fireEvent.click(catalogSummary);
    expect(densityChoice('Compacta')).toHaveAttribute('aria-pressed', 'true');
    expect(openPreview()).toHaveTextContent('"density":"compact"');
    expect(mocks.saveSiteDraft).not.toHaveBeenCalled();
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
  });

  it('blocks saving and publishing while color input is invalid', async () => {
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    openSection('Identidad visual');
    const hex = screen.getByRole('textbox', { name: 'Hexadecimal principal' });
    fireEvent.change(hex, { target: { value: '#abc' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Publicar diseño' })).toBeDisabled();
    fireEvent.change(hex, { target: { value: '#aabbcc' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Guardar borrador' })).toBeEnabled());
  });

  it('reports actual local changes to its parent and clears them after save', async () => {
    const onDirtyChange = vi.fn();
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} onDirtyChange={onDirtyChange} />);
    await screen.findByText('Guardar borrador');
    fireEvent.click(densityChoice('Compacta'));
    await waitFor(() => expect(onDirtyChange).toHaveBeenCalledWith(true));
    fireEvent.click(screen.getByText('Guardar borrador'));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
    expect(mocks.publishSiteDraft).not.toHaveBeenCalled();
  });

  it('reports successful publication separately when its refresh fails', async () => {
    mocks.getSiteBuilderState.mockResolvedValueOnce(builder()).mockResolvedValueOnce({ success: false, message: 'refresh failed' });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    fireEvent.click(await screen.findByText('Publicar diseño'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('El sitio se publicó, pero no se pudo actualizar el panel. Pulsa Actualizar.'));
    expect(mocks.publishSiteDraft).toHaveBeenCalledTimes(1);
  });

  it('reports successful restoration separately when its refresh fails', async () => {
    mocks.getSiteBuilderState.mockResolvedValueOnce(builder()).mockResolvedValueOnce({ success: false, message: 'refresh failed' });
    render(<EcommerceSiteBuilderFoundation isPro portal={portal} />);
    fireEvent.click(await screen.findByText('Restaurar v1'));
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith('La versión se restauró como borrador, pero no se pudo actualizar el panel. Pulsa Actualizar.'));
    expect(mocks.restoreSiteVersion).toHaveBeenCalledTimes(1);
  });
});
