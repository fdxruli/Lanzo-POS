import { registerAdminUpdateBlocker } from '../../pwa/adminUpdateSafety';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Eye, RefreshCw, Save, Send } from 'lucide-react';
import { toast } from 'react-hot-toast';
import { createEcommerceSiteBuilderOperation } from '../../services/ecommerce/ecommerceSiteBuilderService';
import { IMAGE_UPLOAD_PURPOSES } from '../../services/storage/imageUploadService';
import { actorRuntimeController } from '../../services/auth/actorRuntimeController';
import {
  buildEcommerceSiteDocumentChecksum,
  migrateEcommerceSiteDocument,
  validateEcommerceSiteDocument
} from '../../utils/ecommerceSiteDocument';
import {
  changeDocumentTemplate,
  moveSection,
  resetDocumentToPreset,
  setDocumentBranding,
  setDocumentTheme,
  setCatalogVisibility,
  setGlobalDensity,
  setSectionLayout
} from '../../utils/ecommerceSiteBuilderDocument';
import EcommercePortalCustomizationPanel from './EcommercePortalCustomizationPanel';
import EcommerceSiteBuilderControls from './site-builder/EcommerceSiteBuilderControls';
import EcommerceSiteBuilderHistory from './site-builder/EcommerceSiteBuilderHistory';
import EcommerceSiteBuilderPreviewModal from './site-builder/EcommerceSiteBuilderPreviewModal';
import EcommerceSiteBuilderStatus from './site-builder/EcommerceSiteBuilderStatus';

const PAGE_SIZE = 20;
const clone = (value) => structuredClone(value);
const PRESERVE_IMAGE = () => ({ intent: 'preserve', file: null, previewUrl: null, uploaded: null });
const emptyBrandingDraft = () => ({ logo: PRESERVE_IMAGE(), cover: PRESERVE_IMAGE() });
const IMAGE_PURPOSE_BY_SLOT = Object.freeze({
  logo: IMAGE_UPLOAD_PURPOSES.BUSINESS_LOGO,
  cover: IMAGE_UPLOAD_PURPOSES.BUSINESS_COVER
});
const AUTHORITY_FAILURE_CODES = new Set([
  'ECOMMERCE_ADMIN_CONTEXT_STALE',
  'ECOMMERCE_SITE_ACCESS_DENIED',
  'ECOMMERCE_ADMIN_ACCESS_DENIED',
  'ECOMMERCE_ADMIN_SESSION_REQUIRED',
  'ECOMMERCE_STAFF_SESSION_REQUIRED',
  'ECOMMERCE_STAFF_SESSION_INVALID',
  'ECOMMERCE_STAFF_PERMISSION_DENIED',
  'ACTOR_CONTEXT_STALE',
  'ACTOR_CONTEXT_LOCKED',
  'ACTOR_TENANT_NOT_READY',
  'ACTOR_TENANT_MISMATCH',
  'ACTOR_DEVICE_REQUIRED',
  'ACTOR_SESSION_REQUIRED',
  'ACTOR_SESSION_INVALID',
  'ACTOR_SESSION_AMBIGUOUS',
  'ACTOR_PERMISSION_DENIED',
  'SECURE_CONTEXT_REQUIRED',
  'STORAGE_UPLOAD_NOT_ALLOWED'
]);
const isAuthorityFailure = (code) => AUTHORITY_FAILURE_CODES.has(code);

const isSafePublicImageUrl = (value) => {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    return !url.search && !url.hash;
  } catch {
    return false;
  }
};

const getPreviewImageUrl = (intent, persistedUrl) => {
  if (intent?.intent === 'set') return intent.previewUrl;
  if (intent?.intent === 'clear') return null;
  return persistedUrl ?? null;
};

export default function EcommerceSiteBuilderFoundation({ isPro, portal, licenseKey, onDirtyChange }) {
  const [remoteState, setRemoteState] = useState(null);
  const [workingDocument, setWorkingDocument] = useState(null);
  const [pendingBranding, setPendingBranding] = useState(emptyBrandingDraft);
  const [versions, setVersions] = useState([]);
  const [hasMoreVersions, setHasMoreVersions] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [restoringVersionId, setRestoringVersionId] = useState(null);
  const [deletingVersionId, setDeletingVersionId] = useState(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [appearanceValid, setAppearanceValid] = useState(true);
  const [saveError, setSaveError] = useState(null);
  const [contextBlocked, setContextBlocked] = useState(false);
  const [actorRuntimeVersion, setActorRuntimeVersion] = useState(0);
  const [panelResetKey, setPanelResetKey] = useState(0);
  const closePreview = useCallback(() => setPreviewOpen(false), []);
  const operationRef = useRef(null);
  const operationSequenceRef = useRef(0);
  const mountedRef = useRef(false);
  const actorRuntimeRef = useRef(actorRuntimeController.getState());
  const portalRef = useRef(portal);
  const contextRef = useRef({ portalId: portal?.id || null, licenseKey, version: 0 });
  const templateCodeRef = useRef(portal?.templateCode);
  const remoteStateRef = useRef(remoteState);
  const workingDocumentRef = useRef(workingDocument);
  const pendingBrandingRef = useRef(pendingBranding);
  const loadedPortalIdentityRef = useRef(undefined);
  const loadedLicenseKeyRef = useRef(undefined);
  const hasLoadedBuilderRef = useRef(false);
  const hasLocalChangesRef = useRef(false);

  portalRef.current = portal;
  remoteStateRef.current = remoteState;
  workingDocumentRef.current = workingDocument;
  pendingBrandingRef.current = pendingBranding;
  if (contextRef.current.portalId !== (portal?.id || null) || contextRef.current.licenseKey !== licenseKey) {
    contextRef.current = {
      portalId: portal?.id || null,
      licenseKey,
      version: contextRef.current.version + 1
    };
  }

  const hasPendingBranding = Object.values(pendingBranding).some((image) => image.intent !== 'preserve');
  const contextMismatch = loadedPortalIdentityRef.current !== undefined && (
    loadedPortalIdentityRef.current !== (portal?.id || null)
    || loadedLicenseKeyRef.current !== licenseKey
  );
  const hasLocalChanges = useMemo(() => (
    Boolean(workingDocument && remoteState?.draft?.document)
    && (
      buildEcommerceSiteDocumentChecksum(workingDocument)
        !== buildEcommerceSiteDocumentChecksum(remoteState.draft.document)
      || hasPendingBranding
    )
  ), [hasPendingBranding, remoteState?.draft?.document, workingDocument]);
  const documentValidation = useMemo(() => (
    workingDocument ? validateEcommerceSiteDocument(workingDocument) : { valid: false }
  ), [workingDocument]);
  const documentNeedsResolution = Boolean(workingDocument) && !documentValidation.valid;
  const builderAppearance = workingDocument?.global?.appearance;
  const builderPortal = useMemo(() => ({
    ...portal,
    templateCode: builderAppearance?.templateCode ?? portal?.templateCode,
    theme: builderAppearance?.theme ?? portal?.theme,
    logoUrl: builderAppearance?.branding ? builderAppearance.branding.logoUrl : portal?.logoUrl,
    coverImageUrl: builderAppearance?.branding ? builderAppearance.branding.coverImageUrl : portal?.coverImageUrl
  }), [builderAppearance, portal]);
  const previewPortal = useMemo(() => ({
    ...builderPortal,
    logoUrl: getPreviewImageUrl(pendingBranding.logo, builderAppearance?.branding?.logoUrl),
    coverImageUrl: getPreviewImageUrl(pendingBranding.cover, builderAppearance?.branding?.coverImageUrl)
  }), [builderAppearance?.branding?.coverImageUrl, builderAppearance?.branding?.logoUrl, builderPortal, pendingBranding]);
  const busy = loading || saving || publishing || Boolean(restoringVersionId) || Boolean(deletingVersionId) || uploading;
  const brandingResolvable = Object.values(pendingBranding).every((image) => (
    image.intent !== 'set'
    || (image.file && typeof image.previewUrl === 'string' && image.previewUrl.startsWith('blob:'))
  ));
  const canSave = Boolean(remoteState?.draft)
    && hasLocalChanges
    && documentValidation.valid
    && appearanceValid
    && brandingResolvable
    && !conflict
    && !contextBlocked
    && !contextMismatch
    && !busy;
  const canPublish = Boolean(remoteState?.draft)
    && Number.isSafeInteger(remoteState?.draft?.revision)
    && remoteState.draft.revision >= 0
    && !hasLocalChanges
    && documentValidation.valid
    && appearanceValid
    && brandingResolvable
    && !conflict
    && !contextBlocked
    && !contextMismatch
    && !saveError
    && !busy;

  const beginOperation = useCallback((kind, snapshot = {}) => {
    const context = contextRef.current;
    const token = {
      id: ++operationSequenceRef.current,
      kind,
      contextVersion: context.version,
      portalId: context.portalId,
      licenseKey: context.licenseKey,
      authority: null,
      expectedRevision: snapshot.expectedRevision ?? null,
      documentChecksum: snapshot.documentChecksum || null,
      selectedBranding: snapshot.selectedBranding || null
    };
    operationRef.current = token;
    return token;
  }, []);
  const isLocalOperationCurrent = useCallback((token) => (
    mountedRef.current
    && operationRef.current === token
    && contextRef.current.version === token.contextVersion
    && contextRef.current.portalId === token.portalId
    && contextRef.current.licenseKey === token.licenseKey
  ), []);
  const isCurrentOperation = useCallback((token) => {
    if (!isLocalOperationCurrent(token)) return false;
    try {
      token.authority?.assertCurrent();
      if (token.expectedRevision !== null
        && remoteStateRef.current?.draft?.revision !== token.expectedRevision) return false;
      if (token.documentChecksum
        && buildEcommerceSiteDocumentChecksum(workingDocumentRef.current) !== token.documentChecksum) return false;
      if (token.selectedBranding && !['logo', 'cover'].every((slot) => (
        pendingBrandingRef.current?.[slot]?.intent === token.selectedBranding[slot]?.intent
        && pendingBrandingRef.current?.[slot]?.file === token.selectedBranding[slot]?.file
        && pendingBrandingRef.current?.[slot]?.previewUrl === token.selectedBranding[slot]?.previewUrl
      ))) return false;
      return true;
    } catch {
      return false;
    }
  }, [isLocalOperationCurrent]);
  const createOperationAuthority = useCallback(async (token) => {
    const assertUiContextCurrent = () => {
      if (!isLocalOperationCurrent(token)) {
        const error = new Error('ECOMMERCE_ADMIN_CONTEXT_STALE');
        error.code = 'ECOMMERCE_ADMIN_CONTEXT_STALE';
        throw error;
      }
      if (token.expectedRevision !== null
        && remoteStateRef.current?.draft?.revision !== token.expectedRevision) {
        const error = new Error('ECOMMERCE_SITE_DRAFT_CONFLICT');
        error.code = 'ECOMMERCE_SITE_DRAFT_CONFLICT';
        throw error;
      }
      if (token.documentChecksum
        && buildEcommerceSiteDocumentChecksum(workingDocumentRef.current) !== token.documentChecksum) {
        const error = new Error('ECOMMERCE_ADMIN_CONTEXT_STALE');
        error.code = 'ECOMMERCE_ADMIN_CONTEXT_STALE';
        throw error;
      }
      if (token.selectedBranding && !['logo', 'cover'].every((slot) => (
        pendingBrandingRef.current?.[slot]?.intent === token.selectedBranding[slot]?.intent
        && pendingBrandingRef.current?.[slot]?.file === token.selectedBranding[slot]?.file
        && pendingBrandingRef.current?.[slot]?.previewUrl === token.selectedBranding[slot]?.previewUrl
      ))) {
        const error = new Error('ECOMMERCE_ADMIN_CONTEXT_STALE');
        error.code = 'ECOMMERCE_ADMIN_CONTEXT_STALE';
        throw error;
      }
    };
    const authority = await createEcommerceSiteBuilderOperation({
      licenseKey: token.licenseKey,
      portalId: token.portalId,
      assertCurrent: assertUiContextCurrent
    });
    token.authority = authority;
    authority.assertCurrent();
    return authority;
  }, [isLocalOperationCurrent]);
  const finishOperation = useCallback((token, finish) => {
    if (!isLocalOperationCurrent(token)) return;
    try {
      token.authority?.assertCurrent();
    } catch {
      operationRef.current = null;
      setContextBlocked(true);
      setSaveError('La sesión o la autorización cambió. Recarga el constructor para continuar.');
      finish?.();
      return;
    }
    operationRef.current = null;
    finish?.();
  }, [isLocalOperationCurrent]);

  const changeAppearance = useCallback((next) => {
    setWorkingDocument((current) => {
      if (!current) return current;
      const currentAppearance = current.global.appearance;
      if (
        next.templateCode === currentAppearance.templateCode
        && JSON.stringify(next.theme || {}) === JSON.stringify(currentAppearance.theme)
      ) return current;
      let result = current;
      if (next.templateCode !== currentAppearance.templateCode) result = changeDocumentTemplate(result, next.templateCode);
      if (JSON.stringify(next.theme || {}) !== JSON.stringify(currentAppearance.theme)) {
        result = setDocumentTheme(result, next.theme || {});
      }
      return result;
    });
    const mergeImage = (current, nextImage) => {
      if (!nextImage || nextImage.intent === 'preserve') return current;
      if (nextImage.intent === 'clear') {
        return { intent: 'clear', file: null, previewUrl: null, uploaded: null };
      }
      if (nextImage.intent !== 'set') return current;
      const sameSelection = current.intent === 'set'
        && current.file === nextImage.file
        && current.previewUrl === nextImage.value;
      return {
        intent: 'set',
        file: nextImage.file || null,
        previewUrl: nextImage.value || null,
        uploaded: sameSelection ? current.uploaded : null
      };
    };
    setPendingBranding((current) => ({
      logo: mergeImage(current.logo, next.logo),
      cover: mergeImage(current.cover, next.cover)
    }));
    setSaveError(null);
  }, []);

  useEffect(() => { templateCodeRef.current = portalRef.current?.templateCode; }, [portal?.templateCode]);
  useLayoutEffect(() => { hasLocalChangesRef.current = hasLocalChanges || conflict || contextBlocked; }, [contextBlocked, conflict, hasLocalChanges]);
  useLayoutEffect(() => {
    onDirtyChange?.(hasLocalChanges || documentNeedsResolution || !appearanceValid || saving || uploading || conflict || contextBlocked || contextMismatch);
  }, [hasLocalChanges, documentNeedsResolution, appearanceValid, saving, uploading, conflict, contextBlocked, contextMismatch, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationRef.current = null;
    };
  }, []);
  useEffect(() => actorRuntimeController.subscribe((nextActor) => {
    const previous = actorRuntimeRef.current;
    actorRuntimeRef.current = nextActor;
    if (
      previous.status === nextActor.status
      && previous.actorKey === nextActor.actorKey
      && previous.sessionId === nextActor.sessionId
      && previous.generation === nextActor.generation
      && previous.deviceRef === nextActor.deviceRef
      && previous.tenant?.opaqueId === nextActor.tenant?.opaqueId
      && previous.tenant?.generation === nextActor.tenant?.generation
      && previous.permissions?.join('|') === nextActor.permissions?.join('|')
    ) return;

    contextRef.current = { ...contextRef.current, version: contextRef.current.version + 1 };
    operationRef.current = null;
    loadedPortalIdentityRef.current = undefined;
    loadedLicenseKeyRef.current = undefined;
    setRemoteState(null);
    remoteStateRef.current = null;
    setWorkingDocument(null);
    workingDocumentRef.current = null;
    setPendingBranding(emptyBrandingDraft());
    pendingBrandingRef.current = emptyBrandingDraft();
    setVersions([]);
    setHasMoreVersions(false);
    setLoading(false);
    setSaving(false);
    setPublishing(false);
    setUploading(false);
    setRestoringVersionId(null);
    setDeletingVersionId(null);
    setConflict(false);
    setSaveError('La sesión o el contexto del actor cambió. Recarga el constructor antes de continuar.');
    setContextBlocked(true);
    setActorRuntimeVersion((version) => version + 1);
  }), []);

  const applyRemoteState = useCallback((result, operation) => {
    const confirmedPortalId = result?.portal?.id || null;
    if (!operation?.portalId || String(confirmedPortalId) !== String(operation.portalId)) {
      const error = new Error('ECOMMERCE_ADMIN_CONTEXT_STALE');
      error.code = 'ECOMMERCE_ADMIN_CONTEXT_STALE';
      throw error;
    }
    const currentPortal = portalRef.current;
    const document = migrateEcommerceSiteDocument(result?.draft?.document, {
      templateCode: result?.portal?.templateCode || templateCodeRef.current,
      theme: result?.portal?.theme || currentPortal?.theme,
      logoUrl: result?.portal?.logoUrl || currentPortal?.logoUrl,
      coverImageUrl: result?.portal?.coverImageUrl || currentPortal?.coverImageUrl
    });
    setRemoteState({ ...result, draft: { ...result.draft, document: clone(document) } });
    remoteStateRef.current = { ...result, draft: { ...result.draft, document: clone(document) } };
    setWorkingDocument(clone(document));
    workingDocumentRef.current = clone(document);
    setPendingBranding(emptyBrandingDraft());
    pendingBrandingRef.current = emptyBrandingDraft();
    loadedPortalIdentityRef.current = operation.portalId;
    loadedLicenseKeyRef.current = operation.licenseKey;
    hasLoadedBuilderRef.current = true;
    if (operation.expectedRevision !== null) {
      operation.expectedRevision = result?.draft?.revision ?? operation.expectedRevision;
      operation.documentChecksum = buildEcommerceSiteDocumentChecksum(document);
      operation.selectedBranding = null;
    }
    setConflict(false);
    setSaveError(null);
    setContextBlocked(false);
    setPanelResetKey((key) => key + 1);
  }, []);

  const applyHistory = useCallback((history) => {
    setVersions(Array.isArray(history.versions) ? history.versions : []);
    setHasMoreVersions(history.hasMore === true);
  }, []);

  const load = useCallback(async () => {
    if (!isPro || operationRef.current) return;
    const operation = beginOperation('load');
    setLoading(true);
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const [builder, history] = await Promise.all([
        authority.getSiteBuilderState(),
        authority.listSiteVersions({ limit: PAGE_SIZE, offset: 0 })
      ]);
      if (!isCurrentOperation(operation)) return;
      if (!builder.success) {
        toast.error(builder.message);
        setSaveError(builder.message);
        if (!remoteStateRef.current || isAuthorityFailure(builder.code)) setContextBlocked(true);
        return;
      }
      applyRemoteState(builder, operation);
      if (history.success) applyHistory(history);
      else toast.error(history.message);
    } catch (error) {
      if (isCurrentOperation(operation)) {
        const message = 'No se pudo cargar el borrador del sitio. Comprueba tu conexión e intenta de nuevo.';
        setSaveError(message);
        if (!remoteStateRef.current || isAuthorityFailure(error?.code)) setContextBlocked(true);
        toast.error(message);
      }
    } finally {
      finishOperation(operation, () => setLoading(false));
    }
  }, [applyHistory, applyRemoteState, beginOperation, createOperationAuthority, finishOperation, isCurrentOperation, isPro]);

  useEffect(() => {
    if (!isPro) {
      hasLoadedBuilderRef.current = false;
      loadedPortalIdentityRef.current = undefined;
      return;
    }
    const portalIdentity = portal?.id || null;
    const currentLicenseKey = licenseKey;
    if (!hasLoadedBuilderRef.current) {
      hasLoadedBuilderRef.current = true;
      loadedPortalIdentityRef.current = portalIdentity;
      loadedLicenseKeyRef.current = currentLicenseKey;
      void load();
      return;
    }
    if (loadedPortalIdentityRef.current === portalIdentity && loadedLicenseKeyRef.current === currentLicenseKey) return;
    if (
      (hasLocalChangesRef.current || operationRef.current)
      && !window.confirm('Cambiaste de portal. Se descartarán tus cambios locales. ¿Deseas continuar?')
    ) {
      operationRef.current = null;
      setLoading(false);
      setSaving(false);
      setPublishing(false);
      setUploading(false);
      setContextBlocked(true);
      return;
    }
    loadedPortalIdentityRef.current = portalIdentity;
    loadedLicenseKeyRef.current = currentLicenseKey;
    operationRef.current = null;
    setRemoteState(null);
    remoteStateRef.current = null;
    setWorkingDocument(null);
    workingDocumentRef.current = null;
    setPendingBranding(emptyBrandingDraft());
    pendingBrandingRef.current = emptyBrandingDraft();
    setVersions([]);
    setHasMoreVersions(false);
    setLoading(false);
    setSaving(false);
    setPublishing(false);
    setUploading(false);
    setRestoringVersionId(null);
    setDeletingVersionId(null);
    setConflict(false);
    setSaveError(null);
    setContextBlocked(true);
    void load();
  }, [isPro, licenseKey, load, portal?.id]);
  useEffect(() => {
    if (!actorRuntimeVersion || !isPro || actorRuntimeRef.current.status !== 'granted') return;
    loadedPortalIdentityRef.current = portalRef.current?.id || null;
    loadedLicenseKeyRef.current = contextRef.current.licenseKey;
    hasLoadedBuilderRef.current = true;
    void load();
  }, [actorRuntimeVersion, isPro, load]);

  useLayoutEffect(() => {
    if (!hasLocalChanges && !documentNeedsResolution && appearanceValid && !saving && !uploading && !conflict && !contextBlocked && !contextMismatch) return undefined;
    const warn = (event) => { event.preventDefault(); event.returnValue = ''; };
    const release = registerAdminUpdateBlocker('Guarda o descarta los cambios del portal antes de actualizar.');
    window.addEventListener('beforeunload', warn);
    return () => { release(); window.removeEventListener('beforeunload', warn); };
  }, [hasLocalChanges, documentNeedsResolution, appearanceValid, saving, uploading, conflict, contextBlocked, contextMismatch]);

  const reloadRemote = useCallback(() => {
    if (hasLocalChanges && !window.confirm('Se descartarán tus cambios locales. ¿Deseas recargar el borrador remoto?')) return;
    if (operationRef.current) return;
    if (contextMismatch) {
      loadedPortalIdentityRef.current = portal?.id || null;
      loadedLicenseKeyRef.current = licenseKey;
      operationRef.current = null;
      setRemoteState(null);
      remoteStateRef.current = null;
      setWorkingDocument(null);
      workingDocumentRef.current = null;
      setPendingBranding(emptyBrandingDraft());
      pendingBrandingRef.current = emptyBrandingDraft();
      setVersions([]);
      setHasMoreVersions(false);
    }
    setSaveError(null);
    void load();
  }, [contextMismatch, hasLocalChanges, licenseKey, load, portal?.id]);

  if (!isPro) return null;
  if (contextMismatch) return <section className="ui-card ecom-builder-shell" role="alert">
    <p>El portal o la licencia cambiaron. Confirma la carga del contexto actual antes de continuar.</p>
    <button type="button" className="btn btn-secondary" onClick={reloadRemote} disabled={busy}><RefreshCw size={16} />Cargar el portal actual</button>
  </section>;
  if (loading && !workingDocument) return <section className="ui-card ecom-builder-shell" aria-live="polite">Cargando constructor…</section>;
  if (!workingDocument) return <section className="ui-card ecom-builder-shell"><p>{saveError || 'No se pudo cargar el borrador.'}</p><button type="button" className="btn btn-secondary" onClick={load}><RefreshCw size={16} />Reintentar</button></section>;

  const save = async () => {
    if (!canSave || operationRef.current) {
      if (conflict || contextBlocked) toast.error('Recarga el borrador o confirma el portal actual antes de guardar.');
      else if (!documentValidation.valid) toast.error('Corrige el diseño antes de guardar el borrador.');
      else if (!brandingResolvable) toast.error('Vuelve a seleccionar la imagen pendiente para poder guardarla.');
      return;
    }
    const expectedRevision = remoteState?.draft?.revision;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      setConflict(true);
      setSaveError('No se pudo confirmar la revisión del borrador. Recarga antes de guardar.');
      toast.error('No se pudo confirmar la revisión del borrador. Recarga antes de guardar.');
      return;
    }
    const selectedBranding = pendingBranding;
    const originalDocument = clone(documentValidation.document);
    const operation = beginOperation('save', {
      expectedRevision,
      documentChecksum: buildEcommerceSiteDocumentChecksum(originalDocument),
      selectedBranding
    });
    setSaving(true);
    setSaveError(null);
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const uploads = {};
      const hasNewFiles = Object.values(selectedBranding).some((image) => image.intent === 'set');
      if (hasNewFiles) setUploading(true);

      for (const slot of ['logo', 'cover']) {
        const image = selectedBranding[slot];
        if (image.intent !== 'set') continue;
        const purpose = IMAGE_PURPOSE_BY_SLOT[slot];
        const cached = image.uploaded;
        if (
          cached
          && cached.publicUrl
          && cached.purpose === purpose
          && authority.authorityFingerprint
          && cached.authorityFingerprint === authority.authorityFingerprint
          && isSafePublicImageUrl(cached.publicUrl)
        ) {
          uploads[slot] = cached.publicUrl;
          continue;
        }
        if (!image.file || !(typeof File !== 'undefined' && image.file instanceof File)) {
          throw new Error(`Vuelve a seleccionar ${slot === 'logo' ? 'el logo' : 'la portada'} para poder guardarlo.`);
        }
        const uploaded = await authority.uploadImageFile({
          file: image.file,
          purpose
        });
        if (!isCurrentOperation(operation)) return;
        if (
          uploaded?.purpose !== purpose
          || uploaded?.authorityFingerprint !== authority.authorityFingerprint
          || !isSafePublicImageUrl(uploaded?.publicUrl)
        ) {
          throw new Error(`No se obtuvo una URL pública válida para ${slot === 'logo' ? 'el logo' : 'la portada'}. Vuelve a intentar la selección.`);
        }
        uploads[slot] = uploaded.publicUrl;
        setPendingBranding((current) => {
          const selected = current[slot];
          if (selected.intent !== 'set' || selected.file !== image.file) return current;
          return {
            ...current,
            [slot]: {
              ...selected,
              uploaded: {
                publicUrl: uploaded.publicUrl,
                purpose,
                authorityFingerprint: authority.authorityFingerprint
              }
            }
          };
        });
      }

      const document = setDocumentBranding(originalDocument, {
        logoUrl: selectedBranding.logo.intent === 'clear'
          ? null
          : selectedBranding.logo.intent === 'set'
            ? uploads.logo
            : originalDocument.global.appearance.branding.logoUrl,
        coverImageUrl: selectedBranding.cover.intent === 'clear'
          ? null
          : selectedBranding.cover.intent === 'set'
            ? uploads.cover
            : originalDocument.global.appearance.branding.coverImageUrl
      });
      const persistableDocument = validateEcommerceSiteDocument(document);
      if (!persistableDocument.valid || /(?:blob|data):/i.test(JSON.stringify(persistableDocument.document || {}))) {
        throw new Error('El diseño contiene una imagen temporal o inválida. Vuelve a seleccionar las imágenes pendientes.');
      }
      setUploading(false);
      const result = await authority.saveSiteDraft({ expectedRevision, document: persistableDocument.document });
      if (!isCurrentOperation(operation)) return;
      if (!result.success) {
        if (result.code === 'ECOMMERCE_SITE_DRAFT_CONFLICT') setConflict(true);
        if (isAuthorityFailure(result.code)) setContextBlocked(true);
        setSaveError(result.message);
        toast.error(result.message);
        return;
      }
      const savedRevision = Number(result.draft?.revision);
      if (!Number.isSafeInteger(savedRevision) || savedRevision <= expectedRevision) {
        const message = 'El servidor confirmó el guardado, pero no devolvió una revisión verificable. Recarga el borrador antes de continuar.';
        setConflict(true);
        setSaveError(message);
        toast.error(message);
        return;
      }
      const returnedDocument = result.draft?.document
        ? validateEcommerceSiteDocument(result.draft.document)
        : null;
      const confirmed = returnedDocument?.valid
        ? returnedDocument.document
        : persistableDocument.document;
      const currentRemoteState = remoteStateRef.current;
      const publishedDocument = currentRemoteState?.published?.document;
      const nextRemoteState = {
        ...currentRemoteState,
        draft: { ...currentRemoteState?.draft, ...result.draft, revision: savedRevision, document: clone(confirmed) },
        hasUnpublishedChanges: !publishedDocument
          || buildEcommerceSiteDocumentChecksum(confirmed) !== buildEcommerceSiteDocumentChecksum(publishedDocument)
      };
      setRemoteState(nextRemoteState);
      remoteStateRef.current = nextRemoteState;
      setWorkingDocument(clone(confirmed));
      workingDocumentRef.current = clone(confirmed);
      setPendingBranding(emptyBrandingDraft());
      pendingBrandingRef.current = emptyBrandingDraft();
      operation.expectedRevision = savedRevision;
      operation.documentChecksum = buildEcommerceSiteDocumentChecksum(confirmed);
      operation.selectedBranding = null;
      setPanelResetKey((key) => key + 1);
      setConflict(false);
      setSaveError(null);

      let refreshed = null;
      try { refreshed = await authority.getSiteBuilderState(); } catch { /* El guardado ya fue confirmado. */ }
      if (!isCurrentOperation(operation)) return;
      if (refreshed?.success && Number(refreshed.draft?.revision) === savedRevision) {
        applyRemoteState(refreshed, operation);
        toast.success('Borrador guardado.');
      } else if (refreshed?.success) {
        const message = 'El borrador se guardó, pero cambió otra revisión. Recarga el borrador antes de publicar.';
        setConflict(true);
        setSaveError(message);
        toast.error(message);
      } else {
        toast.success('Borrador guardado. No se pudo actualizar el panel; la revisión confirmada sigue disponible para publicar.');
      }
    } catch (error) {
      if (!isCurrentOperation(operation)) return;
      const message = error?.message || 'No se pudo guardar el borrador. Revisa tu conexión e intenta de nuevo.';
      if (!operation.authority || isAuthorityFailure(error?.code)) setContextBlocked(true);
      setSaveError(message);
      toast.error(message);
    } finally {
      finishOperation(operation, () => {
        setSaving(false);
        setUploading(false);
      });
    }
  };

  const publish = async () => {
    if (!canPublish || operationRef.current) {
      toast.error('Guarda un borrador válido y resuelve los conflictos antes de publicar.');
      return;
    }
    const expectedRevision = remoteState?.draft?.revision;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      setConflict(true);
      toast.error('No se pudo confirmar la revisión del borrador. Recarga antes de publicar.');
      return;
    }
    const operation = beginOperation('publish', {
      expectedRevision,
      documentChecksum: buildEcommerceSiteDocumentChecksum(workingDocument)
    });
    setPublishing(true);
    let published = false;
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const result = await authority.publishSiteDraft({ expectedRevision });
      if (!isCurrentOperation(operation)) return;
      if (!result.success) {
        if (result.code === 'ECOMMERCE_SITE_DRAFT_CONFLICT') {
          setConflict(true);
          setSaveError(result.message);
        }
        if (isAuthorityFailure(result.code)) setContextBlocked(true);
        toast.error(result.message);
        return;
      }
      published = true;
      const [builder, history] = await Promise.all([
        authority.getSiteBuilderState(),
        authority.listSiteVersions({ limit: PAGE_SIZE, offset: 0 })
      ]);
      if (!isCurrentOperation(operation)) return;
      if (builder.success && builder.draft?.revision === expectedRevision) {
        applyRemoteState(builder, operation);
        if (history.success) applyHistory(history);
        else toast.error(history.message || 'La publicación se confirmó, pero no se pudo actualizar el historial.');
        toast.success(result.idempotent ? 'La versión publicada ya está vigente.' : 'Sitio publicado.');
      } else if (builder.success && builder.draft?.revision !== expectedRevision) {
        setConflict(true);
        const message = 'Se publicó la revisión confirmada, pero el borrador ya tiene otra revisión. Recarga antes de continuar.';
        setSaveError(message);
        toast.error(message);
      } else {
        toast.error('El sitio se publicó, pero no se pudo actualizar el panel. Pulsa Actualizar.');
      }
    } catch {
      if (!isCurrentOperation(operation)) return;
      if (!operation.authority) setContextBlocked(true);
      toast.error(published
        ? 'El sitio se publicó, pero no se pudo actualizar el panel. Pulsa Actualizar.'
        : 'No se pudo publicar el sitio. Intenta nuevamente.');
    } finally {
      finishOperation(operation, () => setPublishing(false));
    }
  };

  const restore = async (versionId) => {
    if (operationRef.current || contextBlocked || contextMismatch) return;
    if (hasLocalChanges && !window.confirm('Tus cambios locales serán reemplazados. ¿Deseas restaurar esta versión?')) return;
    const operation = beginOperation(`restore:${versionId}`);
    setRestoringVersionId(versionId);
    let restored = false;
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const result = await authority.restoreSiteVersion(versionId);
      if (!isCurrentOperation(operation)) return;
      if (!result.success) {
        if (isAuthorityFailure(result.code)) setContextBlocked(true);
        toast.error(result.message);
        return;
      }
      restored = true;
      const builder = await authority.getSiteBuilderState();
      if (!isCurrentOperation(operation)) return;
      if (builder.success) {
        applyRemoteState(builder, operation);
        toast.success(result.legacyStructureRestored
          ? 'Se restauró una estructura heredada con tu identidad visual actual. Revísala y publícala cuando esté lista.'
          : 'La versión se restauró como borrador. Revísala y publícala cuando esté lista.');
      } else {
        toast.error('La versión se restauró como borrador, pero no se pudo actualizar el panel. Pulsa Actualizar.');
      }
    } catch {
      if (!isCurrentOperation(operation)) return;
      if (!operation.authority) setContextBlocked(true);
      toast.error(restored
        ? 'La versión se restauró como borrador, pero no se pudo actualizar el panel. Pulsa Actualizar.'
        : 'No se pudo restaurar la versión del sitio.');
    } finally {
      finishOperation(operation, () => setRestoringVersionId(null));
    }
  };

  const loadMoreVersions = async () => {
    if (operationRef.current || contextBlocked || contextMismatch) return;
    const operation = beginOperation('history');
    setLoadingMore(true);
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const result = await authority.listSiteVersions({ limit: PAGE_SIZE, offset: versions.length });
      if (!isCurrentOperation(operation)) return;
      if (!result.success) {
        if (isAuthorityFailure(result.code)) setContextBlocked(true);
        toast.error(result.message);
        return;
      }
      setVersions((current) => [...current, ...(Array.isArray(result.versions) ? result.versions : [])]);
      setHasMoreVersions(result.hasMore === true);
    } catch (error) {
      if (isCurrentOperation(operation)) {
        if (!operation.authority || isAuthorityFailure(error?.code)) setContextBlocked(true);
        toast.error('No se pudo cargar el historial del sitio.');
      }
    } finally {
      finishOperation(operation, () => setLoadingMore(false));
    }
  };

  const discardChanges = () => {
    if (!hasLocalChanges && !conflict && !contextBlocked) return;
    if (!window.confirm('Se descartarán las modificaciones locales. ¿Deseas continuar?')) return;
    setPendingBranding(emptyBrandingDraft());
    pendingBrandingRef.current = emptyBrandingDraft();
    setConflict(false);
    setSaveError(null);
    setPanelResetKey((key) => key + 1);
    if (contextBlocked || contextMismatch) {
      loadedPortalIdentityRef.current = portal?.id || null;
      loadedLicenseKeyRef.current = licenseKey;
      operationRef.current = null;
      setRemoteState(null);
      remoteStateRef.current = null;
      setWorkingDocument(null);
      workingDocumentRef.current = null;
      setVersions([]);
      setHasMoreVersions(false);
      void load();
      return;
    }
    const restoredDocument = remoteState?.draft?.document ? clone(remoteState.draft.document) : workingDocument;
    setWorkingDocument(restoredDocument);
    workingDocumentRef.current = restoredDocument;
  };
  const reset = () => {
    if (hasLocalChanges && !window.confirm('Se reemplazarán tus cambios locales por el diseño base. ¿Deseas continuar?')) return;
    const next = resetDocumentToPreset(workingDocument, workingDocument.global.appearance.templateCode);
    setWorkingDocument(next);
    workingDocumentRef.current = next;
    setSaveError(null);
  };

  const deleteVersion = async (version) => {
    if (operationRef.current || contextBlocked || contextMismatch || version?.id === remoteState?.published?.versionId) return;
    if (!window.confirm(`Eliminar definitivamente la versión ${version.versionNumber}? Esta acción no se puede deshacer.`)) return;
    const operation = beginOperation(`delete:${version.id}`);
    setDeletingVersionId(version.id);
    try {
      const authority = await createOperationAuthority(operation);
      if (!isCurrentOperation(operation)) return;
      const result = await authority.deleteSiteVersion(version.id);
      if (!isCurrentOperation(operation)) return;
      if (!result.success) {
        if (isAuthorityFailure(result.code)) setContextBlocked(true);
        toast.error(result.message);
        return;
      }
      const history = await authority.listSiteVersions({ limit: PAGE_SIZE, offset: 0 });
      if (!isCurrentOperation(operation)) return;
      if (history.success) applyHistory(history);
      else setVersions((current) => current.filter((item) => item.id !== version.id));
      toast.success(`Versión ${version.versionNumber} eliminada.`);
    } catch (error) {
      if (isCurrentOperation(operation)) {
        if (!operation.authority || isAuthorityFailure(error?.code)) setContextBlocked(true);
        toast.error('No se pudo eliminar la versión del sitio.');
      }
    } finally {
      finishOperation(operation, () => setDeletingVersionId(null));
    }
  };
  return (
    <section className="ui-card ecom-builder-shell" aria-labelledby="site-builder-title">
      <div className="ecom-builder-heading">
        <div>
          <span className="ecom-admin-eyebrow">Constructor del sitio</span>
          <h2 id="site-builder-title">Diseño de tu tienda</h2>
          <p>Personalizar → Vista previa → Guardar borrador → Publicar diseño</p>
        </div>
        <div className="ecom-builder-header-actions">
          <button type="button" className="btn btn-secondary" aria-haspopup="dialog" aria-expanded={previewOpen} onClick={() => setPreviewOpen(true)}><Eye size={16} />Vista previa</button>
          <button type="button" className="btn btn-secondary" onClick={reloadRemote} disabled={busy}><RefreshCw size={16} />Actualizar</button>
        </div>
      </div>
      <EcommerceSiteBuilderStatus
        hasLocalChanges={hasLocalChanges}
        hasUnpublishedChanges={remoteState?.hasUnpublishedChanges === true}
        conflict={conflict}
        saving={saving}
        uploading={uploading}
        saveError={saveError}
      />
      <small className="ecom-builder-published-version">{remoteState?.published?.versionNumber !== null && remoteState?.published?.versionNumber !== undefined
        ? 'Versión pública vigente: ' + remoteState.published.versionNumber
        : 'Sin una versión de diseño publicada'}</small>
      {contextBlocked && <div className="ecom-builder-conflict" role="alert">
        <p>La sesión o el contexto de autorización cambió. Las operaciones quedan bloqueadas hasta confirmar una nueva carga.</p>
        <button type="button" className="btn btn-secondary" onClick={reloadRemote}>Descartar y cargar el portal actual</button>
      </div>}
      {conflict && <div className="ecom-builder-conflict" role="alert">
        <p>Hay otra revisión guardada. Guarda no está disponible hasta que confirmes el borrador remoto. Recargar reemplazará los cambios locales; también puedes descartarlos.</p>
        <button type="button" className="btn btn-secondary" onClick={reloadRemote}>Recargar borrador remoto</button>
      </div>}
      <EcommercePortalCustomizationPanel key={panelResetKey} isPro portal={builderPortal} licenseKey={licenseKey}
        disabled={loading || saving || publishing || contextBlocked || contextMismatch || Boolean(restoringVersionId) || Boolean(deletingVersionId)}
        onChange={changeAppearance} onBusyChange={setUploading} onValidationChange={setAppearanceValid} />
      <div className="ecom-builder-main">
        <EcommerceSiteBuilderControls document={workingDocument} disabled={busy || contextBlocked || contextMismatch} mode="structure"
          onDensity={(value) => { setWorkingDocument((current) => setGlobalDensity(current, value)); setSaveError(null); }}
          onLayout={(type, value) => { setWorkingDocument((current) => setSectionLayout(current, type, value)); setSaveError(null); }}
          onCatalogVisibility={(property, value) => { setWorkingDocument((current) => setCatalogVisibility(current, property, value)); setSaveError(null); }}
          onMove={(id, direction) => { setWorkingDocument((current) => moveSection(current, id, direction)); setSaveError(null); }} onReset={reset} />
        <EcommerceSiteBuilderControls document={workingDocument} disabled={busy || contextBlocked || contextMismatch} mode="catalog"
          onDensity={(value) => { setWorkingDocument((current) => setGlobalDensity(current, value)); setSaveError(null); }}
          onLayout={(type, value) => { setWorkingDocument((current) => setSectionLayout(current, type, value)); setSaveError(null); }}
          onCatalogVisibility={(property, value) => { setWorkingDocument((current) => setCatalogVisibility(current, property, value)); setSaveError(null); }}
          onMove={(id, direction) => { setWorkingDocument((current) => moveSection(current, id, direction)); setSaveError(null); }} onReset={reset} />
      </div>
      <div className="ecom-builder-actions" aria-label="Guardar y publicar diseño">
        <div className="ecom-builder-save-meta">
          <small>Revisión del borrador: <b>{remoteState?.draft?.revision ?? '—'}</b></small>
        </div>
        {hasLocalChanges && <button type="button" className="btn btn-secondary" onClick={discardChanges} disabled={busy}>Descartar cambios</button>}
        <button type="button" className="btn btn-secondary" onClick={save} disabled={!canSave}><Save size={16} />{uploading ? 'Subiendo…' : saving ? 'Guardando…' : 'Guardar borrador'}</button>
        <button type="button" className="btn btn-primary" onClick={publish} disabled={!canPublish}><Send size={16} />{publishing ? 'Publicando…' : 'Publicar diseño'}</button>
      </div>
      <EcommerceSiteBuilderHistory versions={versions} publishedVersionId={remoteState?.published?.versionId} hasMore={hasMoreVersions} loadingMore={loadingMore} restoringVersionId={restoringVersionId} deletingVersionId={deletingVersionId} disabled={busy || contextBlocked || contextMismatch} onRestore={restore} onDelete={deleteVersion} onLoadMore={loadMoreVersions} />
      {previewOpen && <EcommerceSiteBuilderPreviewModal document={workingDocument} portal={previewPortal} onClose={closePreview} />}
    </section>
  );
}
