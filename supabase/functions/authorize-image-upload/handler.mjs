import { authorizeImageUploadPurpose } from './authorizationPolicy.mjs';

const BUCKET = 'images';
const PUBLIC_PREFIX = 'public_uploads';
const PURPOSE_LIMITS = Object.freeze({
  'business-logo': 2 * 1024 * 1024,
  'business-cover': 5 * 1024 * 1024,
  'product-image': 4 * 1024 * 1024,
  'category-image': 4 * 1024 * 1024,
  'restaurant-item-image': 4 * 1024 * 1024,
  'profile-image': 2 * 1024 * 1024,
  misc: 4 * 1024 * 1024
});
const ALLOWED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif']);
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const MIME_EXTENSION_COMPATIBILITY = Object.freeze({
  'image/jpeg': new Set(['jpg', 'jpeg']),
  'image/png': new Set(['png']),
  'image/webp': new Set(['webp']),
  'image/gif': new Set(['gif'])
});
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
});
const FRIENDLY_MESSAGES = Object.freeze({
  STORAGE_UPLOAD_RATE_LIMITED: 'Demasiados intentos al subir imágenes. Espera unos minutos e intenta de nuevo.',
  INVALID_IMAGE_TYPE: 'El archivo debe ser una imagen JPG, PNG, WEBP o GIF.',
  IMAGE_TOO_LARGE: 'La imagen es demasiado grande. Reduce el tamaño e intenta de nuevo.',
  INVALID_IMAGE_PATH: 'No se pudo preparar la ruta segura de la imagen.',
  STORAGE_UPLOAD_NOT_ALLOWED: 'No tienes permiso para subir esta imagen.',
  STORAGE_UPLOAD_FAILED: 'No se pudo subir la imagen. Revisa tu conexión e intenta de nuevo.',
  INVALID_REQUEST: 'No se pudo procesar la imagen. Intenta de nuevo.',
  ACTOR_SESSION_REQUIRED: 'Vuelve a iniciar sesión para subir esta imagen.',
  ACTOR_SESSION_INVALID: 'La sesión de actor ya no es válida. Vuelve a iniciar sesión.',
  ACTOR_SESSION_EXPIRED: 'La sesión de actor expiró. Vuelve a iniciar sesión.',
  LICENSE_NOT_FOUND: 'No se encontró la licencia activa.',
  LICENSE_NOT_ACTIVE: 'La licencia no está activa.',
  LICENSE_EXPIRED: 'La licencia expiró.',
  DEVICE_NOT_ALLOWED: 'Este dispositivo no está autorizado.',
  DEVICE_NOT_ACTIVE: 'Este dispositivo está desactivado.',
  DEVICE_TOKEN_REQUIRED: 'No se pudo confirmar el dispositivo.',
  DEVICE_TOKEN_INVALID: 'La sesión segura del dispositivo cambió. Vuelve a iniciar sesión.',
  STAFF_SESSION_REQUIRED: 'Inicia sesión como personal para subir esta imagen.',
  STAFF_SESSION_INVALID: 'La sesión del personal ya no es válida. Vuelve a iniciar sesión.',
  STAFF_SESSION_EXPIRED: 'La sesión del personal expiró. Vuelve a iniciar sesión.',
  STAFF_USER_INACTIVE: 'La cuenta del personal está desactivada.',
  ACTOR_SESSION_AMBIGUOUS: 'No se pudo resolver la sesión activa. Vuelve a iniciar sesión.',
  LICENSE_KEY_REQUIRED: 'No se encontró la licencia activa.',
  DEVICE_FINGERPRINT_REQUIRED: 'No se pudo confirmar este dispositivo.',
  AUTHORITY_CHECK_UNAVAILABLE: 'No se pudo verificar la autorización. Intenta de nuevo.'
});
const AUTH_HTTP_STATUS = Object.freeze({
  ACTOR_SESSION_REQUIRED: 401,
  ACTOR_SESSION_INVALID: 401,
  ACTOR_SESSION_EXPIRED: 401,
  STAFF_SESSION_REQUIRED: 401,
  STAFF_SESSION_INVALID: 401,
  STAFF_SESSION_EXPIRED: 401,
  ACTOR_SESSION_AMBIGUOUS: 401,
  LICENSE_NOT_FOUND: 403,
  LICENSE_NOT_ACTIVE: 403,
  LICENSE_EXPIRED: 403,
  DEVICE_NOT_ALLOWED: 403,
  DEVICE_NOT_ACTIVE: 403,
  DEVICE_TOKEN_REQUIRED: 403,
  DEVICE_TOKEN_INVALID: 403,
  LICENSE_KEY_REQUIRED: 400,
  DEVICE_FINGERPRINT_REQUIRED: 400
});

const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const jsonResponse = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
});

const fail = (code, status = 400, extra = {}) => jsonResponse(status, {
  success: false,
  code,
  message: FRIENDLY_MESSAGES[code] || FRIENDLY_MESSAGES.STORAGE_UPLOAD_FAILED,
  ...extra
});

function hasUnsafePathContent(value) {
  const lower = value.toLowerCase();
  return value.includes('..') || value.includes('/') || value.includes('\\')
    || lower.includes('%2f') || lower.includes('%5c') || lower.includes('%00')
    || /[\u0000-\u001f\u007f]/u.test(value) || /\s/u.test(value);
}

function validateRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'INVALID_REQUEST' };
  }
  const licenseKey = cleanText(input.license_key);
  const deviceFingerprint = cleanText(input.device_fingerprint);
  const securityToken = cleanText(input.security_token);
  const actorSessionToken = cleanText(input.staff_session_token || '');
  const purpose = cleanText(input.purpose || 'misc').toLowerCase();
  const filename = cleanText(input.filename);
  const mimeType = cleanText(input.mime_type).toLowerCase();
  const sizeBytes = Number(input.size_bytes);
  const extension = filename.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1] || '';

  if (!licenseKey) return { ok: false, code: 'LICENSE_KEY_REQUIRED' };
  if (!deviceFingerprint) return { ok: false, code: 'DEVICE_FINGERPRINT_REQUIRED' };
  if (!securityToken) return { ok: false, code: 'DEVICE_TOKEN_REQUIRED' };
  if (!actorSessionToken) return { ok: false, code: 'ACTOR_SESSION_REQUIRED' };
  if (!Object.hasOwn(PURPOSE_LIMITS, purpose)) return { ok: false, code: 'STORAGE_UPLOAD_NOT_ALLOWED' };
  if (!filename || filename.length > 180 || hasUnsafePathContent(filename)) {
    return { ok: false, code: 'INVALID_IMAGE_PATH' };
  }
  if (!ALLOWED_EXTENSIONS.has(extension) || !ALLOWED_MIME_TYPES.has(mimeType)
      || !MIME_EXTENSION_COMPATIBILITY[mimeType]?.has(extension)) {
    return { ok: false, code: 'INVALID_IMAGE_TYPE' };
  }
  const maxSizeBytes = PURPOSE_LIMITS[purpose];
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxSizeBytes) {
    return { ok: false, code: 'IMAGE_TOO_LARGE', maxSizeBytes };
  }
  return {
    ok: true, licenseKey, deviceFingerprint, securityToken, actorSessionToken,
    purpose, mimeType, sizeBytes: Math.trunc(sizeBytes), extension, maxSizeBytes
  };
}

function actorFailureCode(result) {
  const candidate = cleanText(result?.data?.code || result?.error?.code).toUpperCase();
  if (Object.hasOwn(FRIENDLY_MESSAGES, candidate)) return candidate;
  if (result?.error) return 'AUTHORITY_CHECK_UNAVAILABLE';
  return 'STORAGE_UPLOAD_NOT_ALLOWED';
}

async function sha256Hex(value, cryptoImpl) {
  const clean = cleanText(value);
  if (!clean) return null;
  const digest = await cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{
 *   getEnv: (name: string) => string | undefined,
 *   createClient: (...args: any[]) => any,
 *   cryptoImpl?: Crypto,
 *   logger?: Pick<Console, 'warn'>
 * }} dependencies
 */
export function createAuthorizeImageUploadHandler({
  getEnv,
  createClient,
  cryptoImpl = globalThis.crypto,
  logger = console
} = {}) {
  if (typeof getEnv !== 'function' || typeof createClient !== 'function') {
    throw new TypeError('getEnv and createClient dependencies are required');
  }

  async function writeAudit(supabase, request, payload) {
    try {
      const [licenseHash, deviceHash, actorSessionHash] = await Promise.all([
        sha256Hex(request?.license_key, cryptoImpl),
        sha256Hex(request?.device_fingerprint, cryptoImpl),
        sha256Hex(request?.staff_session_token, cryptoImpl)
      ]);
      if (!licenseHash) return;
      await supabase.from('storage_upload_audit').insert({
        license_key_hash: licenseHash,
        device_fingerprint_hash: deviceHash,
        staff_session_hash: actorSessionHash,
        purpose: cleanText(request?.purpose || 'misc') || 'misc',
        bucket_id: BUCKET,
        object_path: payload.objectPath || '',
        mime_type: cleanText(request?.mime_type || '').toLowerCase() || null,
        size_bytes: Number.isFinite(Number(request?.size_bytes)) ? Math.trunc(Number(request.size_bytes)) : null,
        status: payload.status,
        code: payload.code || null,
        metadata: payload.metadata || {}
      });
    } catch (error) {
      logger.warn('[SEC.3] storage upload audit failed', error?.code || 'AUDIT_FAILED');
    }
  }

  return async function handleAuthorizeImageUpload(req) {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    if (req.method !== 'POST') return fail('INVALID_REQUEST', 405);

    let body;
    try {
      body = await req.json();
    } catch {
      return fail('INVALID_REQUEST', 400);
    }

    const supabaseUrl = getEnv('SUPABASE_URL');
    const serverKey = getEnv('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serverKey) return fail('STORAGE_UPLOAD_FAILED', 500);
    const supabase = createClient(supabaseUrl, serverKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const auditRequest = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const validation = validateRequest(body);
    if (!validation.ok) {
      await writeAudit(supabase, auditRequest, { status: 'rejected', code: validation.code });
      const validationStatus = validation.code === 'IMAGE_TOO_LARGE' ? 413
        : (AUTH_HTTP_STATUS[validation.code] || (validation.code === 'STORAGE_UPLOAD_NOT_ALLOWED' ? 403 : 400));
      return fail(validation.code, validationStatus,
        { max_size_bytes: validation.maxSizeBytes || null });
    }

    const rateLimit = await supabase.rpc('enforce_pos_rpc_rate_limit_v2', {
      p_license_key: validation.licenseKey,
      p_device_fingerprint: validation.deviceFingerprint,
      p_staff_session_token: validation.actorSessionToken,
      p_rpc_name: 'authorize_image_upload',
      p_scope: 'STORAGE_UPLOAD',
      p_max_attempts: 30,
      p_window_seconds: 600,
      p_block_seconds: 900,
      p_code: 'STORAGE_UPLOAD_RATE_LIMITED',
      p_metadata: { purpose: validation.purpose, mime_type: validation.mimeType, size_bytes: validation.sizeBytes }
    });
    if (rateLimit.error || !rateLimit.data) {
      logger.warn('[SEC.3] rate limit RPC failed', rateLimit.error?.code || 'RATE_LIMIT_FAILED');
      await writeAudit(supabase, body, { status: 'error', code: 'STORAGE_UPLOAD_FAILED' });
      return fail('STORAGE_UPLOAD_FAILED', 503);
    }
    if (rateLimit.data.allowed === false) {
      const code = cleanText(rateLimit.data.code) || 'STORAGE_UPLOAD_RATE_LIMITED';
      const status = code === 'STORAGE_UPLOAD_RATE_LIMITED' ? 429 : (AUTH_HTTP_STATUS[code] || 403);
      await writeAudit(supabase, body, { status: status === 429 ? 'rate_limited' : 'rejected', code });
      return fail(code, status, status === 429
        ? { retry_after_seconds: rateLimit.data.retry_after_seconds || null }
        : {});
    }

    const actorContextResult = await supabase.rpc('validate_pos_rpc_rate_limit_context', {
      p_license_key: validation.licenseKey,
      p_device_fingerprint: validation.deviceFingerprint,
      p_security_token: validation.securityToken,
      p_staff_session_token: validation.actorSessionToken
    });
    const actorContext = actorContextResult.data;
    if (actorContextResult.error || actorContext?.success !== true || actorContext?.allowed !== true
        || !cleanText(actorContext?.actor_type) || !cleanText(actorContext?.actor_key)) {
      const code = actorFailureCode(actorContextResult);
      const status = AUTH_HTTP_STATUS[code] || (code === 'AUTHORITY_CHECK_UNAVAILABLE' ? 503 : 403);
      await writeAudit(supabase, body, { status: code === 'AUTHORITY_CHECK_UNAVAILABLE' ? 'error' : 'rejected', code });
      return fail(code, status);
    }

    const actorType = cleanText(actorContext.actor_type).toLowerCase();
    const actorKey = cleanText(actorContext.actor_key);
    const deviceMode = cleanText(actorContext.device_mode).toLowerCase();
    if (!['admin', 'staff'].includes(actorType) || !['admin_only', 'staff_only', 'shared'].includes(deviceMode)) {
      await writeAudit(supabase, body, { status: 'rejected', code: 'STORAGE_UPLOAD_NOT_ALLOWED', metadata: { reason: 'ACTOR_CONTEXT_INVALID' } });
      return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
    }

    const uploadAuthorization = authorizeImageUploadPurpose({
      actorType,
      deviceMode,
      actorPermissions: actorContext.actor_permissions,
      effectiveFeatures: actorContext.features,
      purpose: validation.purpose
    });
    if (!uploadAuthorization.allowed) {
      await writeAudit(supabase, body, {
        status: 'rejected', code: 'STORAGE_UPLOAD_NOT_ALLOWED', metadata: { reason: uploadAuthorization.reason }
      });
      return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
    }

    const licenseHash = await sha256Hex(validation.licenseKey, cryptoImpl);
    if (!licenseHash || !cleanText(actorContext.license_id)) {
      await writeAudit(supabase, body, { status: 'rejected', code: 'STORAGE_UPLOAD_NOT_ALLOWED' });
      return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
    }

    const objectPath = `${PUBLIC_PREFIX}/${licenseHash}/${validation.purpose}/${cryptoImpl.randomUUID()}.${validation.extension}`;
    // An offline product row can refer to this route before the server sees it.
    // Reserve product images immediately, including for older installed clients.
    const lifecycleStatus = validation.purpose === 'product-image' ? 'retained' : 'pending';
    const lifecycleInsert = await supabase.from('storage_image_upload_lifecycle').insert({
      object_path: objectPath,
      license_id: actorContext.license_id,
      license_key_hash: licenseHash,
      purpose: validation.purpose,
      status: lifecycleStatus
    });
    if (lifecycleInsert.error) {
      logger.warn('[SEC.3] image lifecycle registration failed', lifecycleInsert.error.code || 'LIFECYCLE_INSERT_FAILED');
      await writeAudit(supabase, body, { status: 'error', code: 'STORAGE_UPLOAD_FAILED' });
      return fail('STORAGE_UPLOAD_FAILED', 503);
    }

    const signedUpload = await supabase.storage.from(BUCKET).createSignedUploadUrl(objectPath);
    if (signedUpload.error || !signedUpload.data?.token) {
      logger.warn('[SEC.3] signed upload URL failed', signedUpload.error?.code || 'SIGNED_UPLOAD_FAILED');
      await writeAudit(supabase, body, { status: 'error', code: 'STORAGE_UPLOAD_FAILED', objectPath });
      return fail('STORAGE_UPLOAD_FAILED', 500);
    }

    await writeAudit(supabase, body, {
      status: 'authorized', objectPath,
      metadata: {
        signed_upload: true,
        device_mode: deviceMode,
        actor_type: actorType,
        actor_key: actorKey,
        path_contract: `${PUBLIC_PREFIX}/{license_hash}/{purpose}/{uuid}.${validation.extension}`
      }
    });

    return jsonResponse(200, {
      success: true,
      bucket: BUCKET,
      path: objectPath,
      public_url_path: objectPath,
      token: signedUpload.data.token,
      signed_url: signedUpload.data.signedUrl || null,
      max_size_bytes: validation.maxSizeBytes,
      mime_type: validation.mimeType,
      purpose: validation.purpose
    });
  };
}
