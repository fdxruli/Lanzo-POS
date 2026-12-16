import { authorizeImageUploadPurpose } from '../authorize-image-upload/authorizationPolicy.mjs';

const BUCKET = 'images';
// Product images may be referenced by offline local catalogs on another
// device. Automatic deletion is limited to immediate server-persisted branding.
const RECONCILABLE_PURPOSES = Object.freeze(['business-logo', 'business-cover']);
const LOCALLY_RETAINABLE_PURPOSES = Object.freeze(['product-image']);
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
});
const MESSAGES = Object.freeze({
  INVALID_REQUEST: 'No se pudo procesar la solicitud. Intenta de nuevo.',
  STORAGE_UPLOAD_NOT_ALLOWED: 'No tienes permiso para administrar esta carga de imagen.',
  STORAGE_UPLOAD_FAILED: 'No se pudo reconciliar la carga de imagen. Intenta de nuevo.',
  STORAGE_UPLOAD_RATE_LIMITED: 'Demasiados intentos. Espera unos minutos e intenta de nuevo.'
});

const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const fail = (code, status = 400) => new Response(JSON.stringify({
  success: false,
  code,
  message: MESSAGES[code] || MESSAGES.STORAGE_UPLOAD_FAILED
}), { status, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' } });
const ok = (body = {}) => new Response(JSON.stringify({ success: true, ...body }), {
  status: 200,
  headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
});

function allowedPurpose(actorContext, purpose) {
  return authorizeImageUploadPurpose({
    actorType: actorContext.actor_type,
    deviceMode: actorContext.device_mode,
    actorPermissions: actorContext.actor_permissions,
    effectiveFeatures: actorContext.features,
    purpose
  }).allowed;
}

function normalizeAllowedPurposes(actorContext) {
  return RECONCILABLE_PURPOSES.filter((purpose) => allowedPurpose(actorContext, purpose));
}

async function hashText(value) {
  const clean = cleanText(value);
  if (!clean) return null;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(clean));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function writeLifecycleAudit(supabase, {
  licenseKey,
  deviceFingerprint,
  actorSessionToken,
  actorContext,
  purpose,
  objectPath,
  status,
  code = null,
  metadata = {}
}, logger) {
  try {
    const [licenseHash, deviceHash, sessionHash, actorHash] = await Promise.all([
      hashText(licenseKey),
      hashText(deviceFingerprint),
      hashText(actorSessionToken),
      hashText(actorContext?.actor_key)
    ]);
    if (!licenseHash) return;
    const result = await supabase.from('storage_upload_audit').insert({
      license_key_hash: licenseHash,
      device_fingerprint_hash: deviceHash,
      staff_session_hash: sessionHash,
      purpose,
      bucket_id: BUCKET,
      object_path: objectPath || '',
      mime_type: null,
      size_bytes: null,
      status,
      code,
      metadata: {
        ...metadata,
        lifecycle_action: metadata.lifecycle_action || 'reconcile',
        actor_type: cleanText(actorContext?.actor_type).toLowerCase() || null,
        actor_key_hash: actorHash
      }
    });
    if (result?.error) logger.warn('[SEC.3] image lifecycle audit failed', result.error.code || 'AUDIT_FAILED');
  } catch (error) {
    logger.warn('[SEC.3] image lifecycle audit failed', error?.code || 'AUDIT_FAILED');
  }
}

/**
 * @param {{
 *   getEnv: (name: string) => string | undefined,
 *   createClient: (...args: any[]) => any,
 *   logger?: Pick<Console, 'warn'>
 * }} dependencies
 */
export function createManageImageUploadLifecycleHandler({
  getEnv,
  createClient,
  logger = console
} = {}) {
  if (typeof getEnv !== 'function' || typeof createClient !== 'function') {
    throw new TypeError('getEnv and createClient dependencies are required');
  }

  return async function handleImageUploadLifecycle(req) {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
    if (req.method !== 'POST') return fail('INVALID_REQUEST', 405);

    let body;
    try { body = await req.json(); } catch { return fail('INVALID_REQUEST', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_REQUEST', 400);

    const licenseKey = cleanText(body.license_key);
    const deviceFingerprint = cleanText(body.device_fingerprint);
    const securityToken = cleanText(body.security_token);
    const actorSessionToken = cleanText(body.staff_session_token);
    const action = cleanText(body.action);
    if (!licenseKey || !deviceFingerprint || !securityToken || !actorSessionToken
        || !['retain', 'protect', 'reconcile'].includes(action)) return fail('INVALID_REQUEST', 400);
    if (action === 'retain' && !/^public_uploads\/[a-f0-9]{64}\/[a-z-]+\/[a-f0-9-]+\.(jpg|jpeg|png|webp|gif)$/u.test(cleanText(body.object_path))) {
      return fail('INVALID_REQUEST', 400);
    }
    if (action === 'protect' && (!Array.isArray(body.object_paths) || body.object_paths.length > 100
        || body.object_paths.some((path) => !/^public_uploads\/[a-f0-9]{64}\/[a-z-]+\/[a-f0-9-]+\.(jpg|jpeg|png|webp|gif)$/u.test(cleanText(path))))) {
      return fail('INVALID_REQUEST', 400);
    }

    const supabaseUrl = getEnv('SUPABASE_URL');
    const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) return fail('STORAGE_UPLOAD_FAILED', 503);
    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    const rateLimit = await supabase.rpc('enforce_pos_rpc_rate_limit_v2', {
      p_license_key: licenseKey,
      p_device_fingerprint: deviceFingerprint,
      p_staff_session_token: actorSessionToken,
      p_rpc_name: 'manage_image_upload_lifecycle',
      p_scope: 'STORAGE_UPLOAD',
      p_max_attempts: 20,
      p_window_seconds: 600,
      p_block_seconds: 900,
      p_code: 'STORAGE_UPLOAD_RATE_LIMITED',
      p_metadata: { action }
    });
    if (rateLimit.error || !rateLimit.data) {
      logger.warn('[SEC.3] image lifecycle rate limit failed', rateLimit.error?.code || 'RATE_LIMIT_FAILED');
      return fail('STORAGE_UPLOAD_FAILED', 503);
    }
    if (rateLimit.data.allowed === false) {
      const code = cleanText(rateLimit.data.code) || 'STORAGE_UPLOAD_RATE_LIMITED';
      return fail(code, code === 'STORAGE_UPLOAD_RATE_LIMITED' ? 429 : 403);
    }

    const contextResult = await supabase.rpc('validate_pos_rpc_rate_limit_context', {
      p_license_key: licenseKey,
      p_device_fingerprint: deviceFingerprint,
      p_security_token: securityToken,
      p_staff_session_token: actorSessionToken
    });
    const actorContext = contextResult.data;
    if (contextResult.error || actorContext?.success !== true || actorContext?.allowed !== true
        || !cleanText(actorContext?.license_id) || !cleanText(actorContext?.actor_key)
        || !['admin', 'staff'].includes(cleanText(actorContext?.actor_type).toLowerCase())
        || !['admin_only', 'staff_only', 'shared'].includes(cleanText(actorContext?.device_mode).toLowerCase())) {
      const code = cleanText(actorContext?.code) || 'STORAGE_UPLOAD_NOT_ALLOWED';
      return fail(code, code.includes('SESSION') ? 401 : (contextResult.error ? 503 : 403));
    }

    const cryptoApi = globalThis.crypto;
    const licenseHashBytes = await cryptoApi.subtle.digest('SHA-256', new TextEncoder().encode(licenseKey));
    const licenseKeyHash = Array.from(new Uint8Array(licenseHashBytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const safePurposes = normalizeAllowedPurposes(actorContext);

    if (action === 'protect') {
      const objectPaths = [...new Set(body.object_paths.map(cleanText))];
      if (objectPaths.some((path) => !path.startsWith(`public_uploads/${licenseKeyHash}/`))) {
        return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
      }
      if (objectPaths.length === 0) return ok({ protected: 0 });
      const lookup = await supabase.from('storage_image_upload_lifecycle')
        .select('object_path, purpose, license_id')
        .eq('license_key_hash', licenseKeyHash)
        .eq('license_id', actorContext.license_id)
        .in('object_path', objectPaths);
      if (lookup.error || !Array.isArray(lookup.data)) return fail('STORAGE_UPLOAD_FAILED', 503);
      const authorizedPaths = lookup.data
        .filter((row) => LOCALLY_RETAINABLE_PURPOSES.includes(row.purpose) && allowedPurpose(actorContext, row.purpose))
        .map((row) => row.object_path);
      const retained = await supabase.rpc('retain_storage_image_uploads', {
        p_object_paths: authorizedPaths,
        p_license_key_hash: licenseKeyHash
      });
      if (retained.error || !Number.isInteger(retained.data)) return fail('STORAGE_UPLOAD_FAILED', 503);
      if (retained.data > 0) {
        await writeLifecycleAudit(supabase, {
          licenseKey,
          deviceFingerprint,
          actorSessionToken,
          actorContext,
          purpose: 'product-image',
          status: 'authorized',
          metadata: { lifecycle_action: 'protect_local_pending_products', protected_count: retained.data }
        }, logger);
      }
      return ok({ protected: retained.data });
    }

    if (action === 'retain') {
      const objectPath = cleanText(body.object_path);
      if (!objectPath.startsWith(`public_uploads/${licenseKeyHash}/`)) return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
      const lookup = await supabase.from('storage_image_upload_lifecycle')
        .select('purpose, license_id, status')
        .eq('object_path', objectPath)
        .eq('license_key_hash', licenseKeyHash)
        .maybeSingle();
      if (lookup.error) return fail('STORAGE_UPLOAD_FAILED', 503);
      if (!lookup.data || lookup.data.license_id !== actorContext.license_id
          || !allowedPurpose(actorContext, lookup.data.purpose)) {
        return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
      }
      const retained = await supabase.rpc('retain_storage_image_upload', {
        p_object_path: objectPath,
        p_license_key_hash: licenseKeyHash
      });
      if (retained.error) return fail('STORAGE_UPLOAD_FAILED', 503);
      if (retained.data !== true) return fail('STORAGE_UPLOAD_NOT_ALLOWED', 409);
      await writeLifecycleAudit(supabase, {
        licenseKey,
        deviceFingerprint,
        actorSessionToken,
        actorContext,
        purpose: lookup.data.purpose,
        objectPath,
        status: 'authorized',
        metadata: { lifecycle_action: 'retain' }
      }, logger);
      return ok({ retained: true });
    }

    if (safePurposes.length === 0) return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
    const claimed = await supabase.rpc('claim_stale_storage_image_uploads', {
      p_license_key_hash: licenseKeyHash,
      p_allowed_purposes: safePurposes,
      p_limit: 10
    });
    if (claimed.error || !Array.isArray(claimed.data)) {
      logger.warn('[SEC.3] image lifecycle claim failed', claimed.error?.code || 'CLAIM_FAILED');
      return fail('STORAGE_UPLOAD_FAILED', 503);
    }

    let removedCount = 0;
    for (const row of claimed.data) {
      const objectPath = cleanText(row?.object_path);
      const purpose = cleanText(row?.purpose);
      if (!objectPath.startsWith(`public_uploads/${licenseKeyHash}/`) || !safePurposes.includes(purpose)) {
        logger.warn('[SEC.3] image lifecycle returned an out-of-scope claim', 'CLAIM_SCOPE_INVALID');
        continue;
      }
      const removal = await supabase.storage.from(BUCKET).remove([objectPath]);
      const finish = await supabase.rpc('finish_storage_image_upload_reconciliation', {
        p_object_path: objectPath,
        p_license_key_hash: licenseKeyHash,
        p_removed: !removal.error
      });
      await writeLifecycleAudit(supabase, {
        licenseKey,
        deviceFingerprint,
        actorSessionToken,
        actorContext,
        purpose,
        objectPath,
        status: removal.error || finish.error || finish.data !== true ? 'error' : 'authorized',
        code: removal.error?.code || finish.error?.code || (finish.data !== true ? 'FINALIZE_FAILED' : null),
        metadata: {
          lifecycle_action: 'reconcile',
          storage_removed: !removal.error,
          state_finalized: !finish.error && finish.data === true
        }
      }, logger);
      if (finish.error || finish.data !== true) {
        logger.warn('[SEC.3] image lifecycle finalization failed', finish.error?.code || 'FINALIZE_FAILED');
        continue;
      }
      if (!removal.error) removedCount += 1;
      else logger.warn('[SEC.3] Storage removal deferred', removal.error.code || 'STORAGE_REMOVE_FAILED');
    }
    return ok({ reconciled: claimed.data.length, removed: removedCount });
  };
}
