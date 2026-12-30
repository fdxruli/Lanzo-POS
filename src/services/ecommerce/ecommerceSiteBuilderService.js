import {
  assertEcommerceAdminAuthorizationCurrent,
  getEcommerceAdminAuthorizationContext,
  normalizeEcommerceAdminFailure
} from './ecommerceAdminService';
import { supabaseClient } from '../supabase';
import { actorRuntimeController } from '../auth/actorRuntimeController';
import { uploadImageFile as sendImageUpload } from '../storage/imageUploadService';
import { getEcommerceSiteBuilderAuthorityFingerprint } from './ecommerceSiteBuilderActorContext';
import { validateEcommerceSiteDocument } from '../../utils/ecommerceSiteDocument';

const SAFE_MESSAGES = {
  ECOMMERCE_SITE_DOCUMENT_INVALID: 'La estructura del sitio no es válida.',
  ECOMMERCE_SITE_DOCUMENT_TOO_LARGE: 'El documento del sitio es demasiado grande.',
  ECOMMERCE_SITE_SCHEMA_UNSUPPORTED: 'Esta versión del sitio no es compatible.',
  ECOMMERCE_SITE_SECTION_INVALID: 'Una sección del sitio no es válida.',
  ECOMMERCE_SITE_REQUIRED_SECTION_MISSING: 'El sitio requiere encabezado, catálogo y pie de página.',
  ECOMMERCE_SITE_DUPLICATE_SECTION: 'El sitio contiene secciones duplicadas.',
  ECOMMERCE_SITE_DRAFT_CONFLICT: 'El borrador cambió en otro dispositivo. Recarga para continuar.',
  ECOMMERCE_SITE_VERSION_NOT_FOUND: 'La versión solicitada ya no está disponible.',
  ECOMMERCE_SITE_PUBLISHED_VERSION_PROTECTED: 'No puedes eliminar la versión publicada actualmente.',
  ECOMMERCE_SITE_VERSION_REFERENCED: 'No puedes eliminar una versión usada para restaurar otra versión.',
  ECOMMERCE_SITE_ACCESS_DENIED: 'Tu plan o permisos no permiten usar el constructor del sitio.',
  ECOMMERCE_ADMIN_CONTEXT_STALE: 'La licencia o el contexto del portal cambió. Recarga el constructor antes de continuar.',
  ACTOR_CONTEXT_STALE: 'La sesión o el dispositivo cambió. Recarga el constructor antes de continuar.',
  ACTOR_CONTEXT_LOCKED: 'La sesión del actor ya no está autorizada. Inicia sesión y recarga el constructor.',
  ACTOR_SESSION_REQUIRED: 'Inicia sesión nuevamente para continuar.',
  ACTOR_SESSION_INVALID: 'La sesión del actor ya no está autorizada. Inicia sesión nuevamente.',
  ACTOR_SESSION_AMBIGUOUS: 'Hay más de una sesión de actor activa. Inicia sesión nuevamente para continuar.',
  ACTOR_PERMISSION_DENIED: 'Tu sesión no tiene permiso para administrar el constructor del sitio.',
  ECOMMERCE_SITE_PUBLISH_FAILED: 'No se pudo publicar el sitio. Intenta nuevamente.',
  ECOMMERCE_SITE_SAVE_FAILED: 'No se pudo guardar el borrador del sitio. Intenta nuevamente.'
};

const failure = (data, fallback) => {
  const result = normalizeEcommerceAdminFailure(data, fallback);
  return { ...result, message: SAFE_MESSAGES[result.code] || result.message || fallback };
};

const normalizeVersionHistory = (result) => {
  if (!result?.success) return result;
  return {
    ...result,
    limit: Math.min(50, Math.max(1, Math.floor(Number(result.limit) || 20))),
    offset: Math.max(0, Math.floor(Number(result.offset) || 0)),
    versions: Array.isArray(result.versions) ? result.versions.map(({ document: _document, ...version }) => version) : []
  };
};

export const createEcommerceSiteBuilderService = ({
  rpc = (name, payload) => supabaseClient?.rpc(name, payload),
  getContext = getEcommerceAdminAuthorizationContext,
  getActorHandle = () => actorRuntimeController.capture('settings_data'),
  assertAuthorityCurrent = assertEcommerceAdminAuthorizationCurrent,
  uploadFile = sendImageUpload,
  getAuthorityFingerprint = getEcommerceSiteBuilderAuthorityFingerprint
} = {}) => {
  const createOperation = async ({
    licenseKey: expectedLicenseKey = null,
    portalId = null,
    assertCurrent: assertUiContextCurrent = () => {}
  } = {}) => {
    assertUiContextCurrent();
    if (typeof portalId !== 'string' || !portalId.trim()) {
      const error = new Error('ECOMMERCE_ADMIN_CONTEXT_STALE');
      error.code = 'ECOMMERCE_ADMIN_CONTEXT_STALE';
      throw error;
    }
    const actorHandle = getActorHandle();
    if (!actorHandle || typeof actorHandle.assertCurrent !== 'function') {
      throw Object.assign(new Error('ACTOR_CONTEXT_LOCKED'), { code: 'ACTOR_CONTEXT_LOCKED' });
    }
    actorHandle.assertCurrent('settings_data');

    // Capture the shared authorization context once. Every RPC and image
    // authorization in this user operation uses these same captured values.
    const context = await getContext({ expectedLicenseKey, actorHandle });
    const licenseKey = expectedLicenseKey || context?.p_license_key || null;
    const assertCurrent = () => {
      actorHandle.assertCurrent('settings_data');
      if (licenseKey) assertAuthorityCurrent({ licenseKey, actorHandle });
      assertUiContextCurrent();
    };
    assertCurrent();

    if (
      !context?.p_license_key
      || context.p_license_key !== licenseKey
      || !context.p_device_fingerprint
      || context.p_device_fingerprint !== actorHandle.deviceRef
      || !context.p_security_token
      || !context.p_staff_session_token
    ) {
      const code = context?.p_device_fingerprint && context.p_device_fingerprint !== actorHandle.deviceRef
        ? 'ACTOR_CONTEXT_STALE'
        : 'ECOMMERCE_SITE_ACCESS_DENIED';
      throw Object.assign(new Error(code), { code });
    }

    const requestContext = Object.freeze({ ...context });
    const authorityFingerprint = await getAuthorityFingerprint({
      portalId,
      authorizationContext: requestContext,
      actorHandle
    });
    assertCurrent();

    const call = async (name, payload, fallback) => {
      try {
        // Keep the check adjacent to dispatch: no asynchronous authority
        // lookup occurs between this check and the request using its snapshot.
        assertCurrent();
        const request = rpc(name, { ...payload, ...requestContext });
        const { data, error } = await request;
        // A late response remains tied to the captured authority and is never
        // returned to a caller whose actor, tenant, license, or portal changed.
        assertCurrent();
        return error || data?.success !== true ? failure(error || data, fallback) : data;
      } catch (error) {
        return failure(error, fallback);
      }
    };

    return Object.freeze({
      assertCurrent,
      authorityFingerprint,
      getSiteBuilderState: () => call(
        'ecommerce_admin_get_site_builder_for_portal_v2',
        { p_expected_portal_id: portalId },
        'No se pudo cargar el constructor del sitio.'
      ),
      saveSiteDraft: ({ expectedRevision, document }) => {
        const validation = validateEcommerceSiteDocument(document);
        if (!validation.valid) return Promise.resolve(failure({ code: validation.code }, 'No se pudo guardar el borrador del sitio.'));
        return call('ecommerce_admin_save_site_draft_for_portal_v2', {
          p_expected_portal_id: portalId,
          p_expected_revision: expectedRevision,
          p_document: validation.document
        }, 'No se pudo guardar el borrador del sitio.');
      },
      publishSiteDraft: ({ expectedRevision } = {}) => {
        if (!Number.isSafeInteger(Number(expectedRevision)) || Number(expectedRevision) < 0) {
          return Promise.resolve(failure({ code: 'ECOMMERCE_SITE_DRAFT_CONFLICT' }, 'No se pudo publicar el sitio.'));
        }
        return call(
          'ecommerce_admin_publish_site_expected_revision_for_portal_v2',
          { p_expected_portal_id: portalId, p_expected_revision: Number(expectedRevision) },
          'No se pudo publicar el sitio.'
        );
      },
      listSiteVersions: ({ limit = 20, offset = 0 } = {}) => call(
        'ecommerce_admin_list_site_versions_for_portal_v2',
        {
          p_expected_portal_id: portalId,
          p_limit: Math.min(50, Math.max(1, Math.floor(Number(limit) || 20))),
          p_offset: Math.max(0, Math.floor(Number(offset) || 0))
        },
        'No se pudo cargar el historial del sitio.'
      ).then(normalizeVersionHistory),
      restoreSiteVersion: (versionId) => call(
        'ecommerce_admin_restore_site_version_for_portal_v2',
        { p_expected_portal_id: portalId, p_version_id: versionId },
        'No se pudo restaurar la versión del sitio.'
      ),
      deleteSiteVersion: (versionId) => call(
        'ecommerce_admin_delete_site_version_for_portal_v2',
        { p_expected_portal_id: portalId, p_version_id: versionId },
        'No se pudo eliminar la versión del sitio.'
      ),
      uploadImageFile: async ({ file, purpose }) => {
        assertCurrent();
        const uploaded = await uploadFile({
          file,
          licenseKey: requestContext.p_license_key,
          purpose,
          securityContext: {
            deviceFingerprint: requestContext.p_device_fingerprint,
            securityToken: requestContext.p_security_token,
            actorSessionToken: requestContext.p_staff_session_token
          },
          assertCurrent
        });
        assertCurrent();
        return uploaded && typeof uploaded === 'object'
          ? { ...uploaded, authorityFingerprint }
          : uploaded;
      }
    });
  };
  return { createOperation };
};

const service = createEcommerceSiteBuilderService();
export const createEcommerceSiteBuilderOperation = service.createOperation;
