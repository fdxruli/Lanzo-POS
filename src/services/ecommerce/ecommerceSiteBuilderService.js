import { getEcommerceAdminAuthorizationContext, normalizeEcommerceAdminFailure } from './ecommerceAdminService';
import { supabaseClient } from '../supabase';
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
  getContext = getEcommerceAdminAuthorizationContext
} = {}) => {
  const call = async (name, payload, fallback) => {
    try {
      const context = await getContext();
      const { data, error } = await rpc(name, { ...context, ...payload });
      return error || data?.success !== true ? failure(error || data, fallback) : data;
    } catch (error) {
      return failure(error, fallback);
    }
  };
  return {
    getSiteBuilderState: () => call('ecommerce_admin_get_site_builder_v2', {}, 'No se pudo cargar el constructor del sitio.'),
    saveSiteDraft: ({ expectedRevision, document }) => {
      const validation = validateEcommerceSiteDocument(document);
      if (!validation.valid) return Promise.resolve(failure({ code: validation.code }, 'No se pudo guardar el borrador del sitio.'));
      return call('ecommerce_admin_save_site_draft_v2', { p_expected_revision: expectedRevision, p_document: validation.document }, 'No se pudo guardar el borrador del sitio.');
    },
    publishSiteDraft: ({ expectedRevision } = {}) => {
      if (!Number.isSafeInteger(Number(expectedRevision)) || Number(expectedRevision) < 0) {
        return Promise.resolve(failure({ code: 'ECOMMERCE_SITE_DRAFT_CONFLICT' }, 'No se pudo publicar el sitio.'));
      }
      return call(
        'ecommerce_admin_publish_site_expected_revision_v2',
        { p_expected_revision: Number(expectedRevision) },
        'No se pudo publicar el sitio.'
      );
    },
    listSiteVersions: ({ limit = 20, offset = 0 } = {}) => call(
      'ecommerce_admin_list_site_versions_v2',
      { p_limit: Math.min(50, Math.max(1, Math.floor(Number(limit) || 20))), p_offset: Math.max(0, Math.floor(Number(offset) || 0)) },
      'No se pudo cargar el historial del sitio.'
    ).then(normalizeVersionHistory),
    restoreSiteVersion: (versionId) => call('ecommerce_admin_restore_site_version_v2', { p_version_id: versionId }, 'No se pudo restaurar la versión del sitio.'),
    deleteSiteVersion: (versionId) => call('ecommerce_admin_delete_site_version_v2', { p_version_id: versionId }, 'No se pudo eliminar la versión del sitio.')
  };
};

const service = createEcommerceSiteBuilderService();
export const getSiteBuilderState = service.getSiteBuilderState;
export const saveSiteDraft = service.saveSiteDraft;
export const publishSiteDraft = service.publishSiteDraft;
export const listSiteVersions = service.listSiteVersions;
export const restoreSiteVersion = service.restoreSiteVersion;
export const deleteSiteVersion = service.deleteSiteVersion;
