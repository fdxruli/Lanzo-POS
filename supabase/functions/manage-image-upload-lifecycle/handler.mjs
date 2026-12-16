import { authorizeImageUploadPurpose } from '../authorize-image-upload/authorizationPolicy.mjs';

const BUCKET = 'images';
// Product images may be referenced by offline local catalogs on another
// device. Automatic deletion is limited to immediate server-persisted branding.
const RECONCILABLE_PURPOSES = Object.freeze(['business-logo', 'business-cover']);
const LOCALLY_RETAINABLE_PURPOSES = Object.freeze(['product-image']);
const SCHEDULED_WORKER_HEADER = 'x-image-lifecycle-worker-token';
const RECONCILIATION_BATCH_LIMIT = 5;
const CORS_HEADERS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-image-lifecycle-worker-token',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
});
const MESSAGES = Object.freeze({
  INVALID_REQUEST: 'No se pudo procesar la solicitud. Intenta de nuevo.',
  STORAGE_UPLOAD_NOT_ALLOWED: 'No tienes permiso para administrar esta carga de imagen.',
  STORAGE_UPLOAD_FAILED: 'No se pudo reconciliar la carga de imagen. Intenta de nuevo.',
  STORAGE_UPLOAD_RATE_LIMITED: 'Demasiados intentos. Espera unos minutos e intenta de nuevo.'
});

const cleanText = (value) => typeof value === 'string' ? value.trim() : '';
const safeCode = (value, fallback = 'STORAGE_ERROR') => {
  const candidate = cleanText(value);
  return /^[A-Za-z0-9_-]{1,64}$/u.test(candidate) ? candidate : fallback;
};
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

function constantTimeTextEqual(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string') return false;
  const maxLength = Math.max(expected.length, actual.length);
  let difference = expected.length ^ actual.length;
  for (let index = 0; index < maxLength; index += 1) {
    difference |= (expected.charCodeAt(index) || 0) ^ (actual.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function isConfirmedMissingObject(error) {
  return Number(error?.status) === 404
    && cleanText(error?.statusCode || error?.code) === 'NoSuchKey';
}

async function inspectStorageObject(supabase, objectPath) {
  try {
    const result = await supabase.storage.from(BUCKET).info(objectPath);
    if (!result?.error && result?.data) return 'present';
    if (isConfirmedMissingObject(result?.error)) return 'absent';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

async function removeClaimedObject(supabase, objectPath) {
  const before = await inspectStorageObject(supabase, objectPath);
  if (before === 'absent') return 'absent';
  if (before !== 'present') return 'ambiguous';

  try {
    const removal = await supabase.storage.from(BUCKET).remove([objectPath]);
    if (removal && !removal.error && Array.isArray(removal.data)) return 'removed';
  } catch {
    // A rejected request can still have removed the remote object.
  }

  // Verify the external side effect after every uncertain remove result.
  // Only Storage's explicit NoSuchKey response confirms absence.
  return (await inspectStorageObject(supabase, objectPath)) === 'absent'
    ? 'absent'
    : 'ambiguous';
}

function isSafeClaim(row) {
  const hash = cleanText(row?.license_key_hash);
  const purpose = cleanText(row?.purpose);
  const path = cleanText(row?.object_path);
  return /^[a-f0-9]{64}$/u.test(hash)
    && RECONCILABLE_PURPOSES.includes(purpose)
    && path.startsWith(`public_uploads/${hash}/${purpose}/`)
    && /^public_uploads\/[a-f0-9]{64}\/(business-logo|business-cover)\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.(jpg|jpeg|png|webp|gif)$/u.test(path)
    && typeof row?.claim_token === 'string'
    && Number.isInteger(Number(row?.claim_generation))
    && Number(row.claim_generation) > 0;
}

async function reconcileClaims(supabase, rows, { licenseKey, deviceFingerprint, actorSessionToken, actorContext, logger }) {
  const counts = { removed: 0, absent: 0, uncertain: 0, failed: 0 };
  for (const row of rows) {
    if (!isSafeClaim(row)) {
      counts.failed += 1;
      logger.warn('[SEC.3] image lifecycle returned an out-of-scope claim', 'CLAIM_SCOPE_INVALID');
      continue;
    }
    const outcome = await removeClaimedObject(supabase, row.object_path);
    let finish;
    try {
      finish = await supabase.rpc('finish_storage_image_upload_reconciliation', {
        p_object_path: row.object_path,
        p_license_key_hash: row.license_key_hash,
        p_claim_token: row.claim_token,
        p_claim_generation: Number(row.claim_generation),
        p_outcome: outcome
      });
    } catch (error) {
      counts.failed += 1;
      logger.warn('[SEC.3] image lifecycle finalization failed', safeCode(error?.code, 'FINALIZE_FAILED'));
      continue;
    }
    if (finish.error || finish.data !== true) {
      counts.failed += 1;
      logger.warn('[SEC.3] image lifecycle finalization failed', safeCode(finish.error?.code, 'FINALIZE_FAILED'));
      continue;
    }

    if (outcome === 'removed') counts.removed += 1;
    else if (outcome === 'absent') counts.absent += 1;
    else counts.uncertain += 1;

    if (licenseKey && actorContext) {
      await writeLifecycleAudit(supabase, {
        licenseKey,
        deviceFingerprint,
        actorSessionToken,
        actorContext,
        purpose: row.purpose,
        objectPath: row.object_path,
        status: outcome === 'ambiguous' ? 'error' : 'authorized',
        code: outcome === 'ambiguous' ? 'STORAGE_RESULT_UNCERTAIN' : null,
        metadata: { lifecycle_action: 'reconcile', storage_outcome: outcome }
      }, logger);
    }
    if (outcome === 'ambiguous') logger.warn('[SEC.3] Storage result remains uncertain', 'STORAGE_RESULT_UNCERTAIN');
  }
  return counts;
}

async function runScheduledReconciliation({ supabase, logger }) {
  const acquired = await supabase.rpc('acquire_storage_image_reconciliation_worker');
  if (acquired.error) {
    logger.warn('[SEC.3] scheduled image lifecycle lease failed', safeCode(acquired.error.code, 'LEASE_FAILED'));
    return fail('STORAGE_UPLOAD_FAILED', 503);
  }
  const leaseToken = cleanText(acquired.data);
  if (!leaseToken) return ok({ skipped: 'already_running' });

  let runId = null;
  let finalOutcome = 'failed';
  let failureCode = null;
  let rows = [];
  let counts = { removed: 0, absent: 0, uncertain: 0, failed: 0 };
  try {
    const started = await supabase.rpc('begin_storage_image_reconciliation_run');
    if (started.error || typeof started.data !== 'string') throw new Error('RUN_START_FAILED');
    runId = started.data;

    const claimed = await supabase.rpc('claim_stale_storage_image_uploads', {
      p_license_key_hash: null,
      p_allowed_purposes: [...RECONCILABLE_PURPOSES],
      p_limit: RECONCILIATION_BATCH_LIMIT
    });
    if (claimed.error || !Array.isArray(claimed.data)) {
      failureCode = safeCode(claimed.error?.code, 'CLAIM_FAILED');
      throw new Error(failureCode);
    }
    rows = claimed.data;
    counts = await reconcileClaims(supabase, rows, { logger });
    finalOutcome = counts.failed > 0 ? 'partial' : (counts.uncertain > 0 ? 'partial' : 'completed');
    if (counts.failed > 0) failureCode = 'FINALIZE_FAILED';
    else if (counts.uncertain > 0) failureCode = 'STORAGE_RESULT_UNCERTAIN';

    const recorded = await supabase.rpc('finish_storage_image_reconciliation_run', {
      p_run_id: runId,
      p_outcome: finalOutcome,
      p_claimed: rows.length,
      p_removed: counts.removed,
      p_absent: counts.absent,
      p_uncertain: counts.uncertain,
      p_failure_code: failureCode
    });
    if (recorded.error || recorded.data !== true) throw new Error('RUN_RECORD_FAILED');
    return ok({ reconciled: rows.length, removed: counts.removed, absent: counts.absent, uncertain: counts.uncertain });
  } catch (error) {
    failureCode = failureCode || safeCode(error?.message, 'RECONCILIATION_FAILED');
    logger.warn('[SEC.3] scheduled image reconciliation failed', failureCode);
    if (runId) {
      await supabase.rpc('finish_storage_image_reconciliation_run', {
        p_run_id: runId,
        p_outcome: finalOutcome,
        p_claimed: rows.length,
        p_removed: counts.removed,
        p_absent: counts.absent,
        p_uncertain: counts.uncertain,
        p_failure_code: failureCode
      });
    }
    return fail('STORAGE_UPLOAD_FAILED', 503);
  } finally {
    try {
      const released = await supabase.rpc('release_storage_image_reconciliation_worker', { p_lease_token: leaseToken });
      if (released.error || released.data !== true) {
        logger.warn('[SEC.3] scheduled image lifecycle lease release failed', safeCode(released.error?.code, 'LEASE_RELEASE_FAILED'));
      }
    } catch (error) {
      logger.warn('[SEC.3] scheduled image lifecycle lease release failed', safeCode(error?.code, 'LEASE_RELEASE_FAILED'));
    }
  }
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
    if (result?.error) logger.warn('[SEC.3] image lifecycle audit failed', safeCode(result.error.code, 'AUDIT_FAILED'));
  } catch (error) {
    logger.warn('[SEC.3] image lifecycle audit failed', safeCode(error?.code, 'AUDIT_FAILED'));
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

    const suppliedWorkerToken = req.headers.get(SCHEDULED_WORKER_HEADER);
    const configuredWorkerToken = getEnv('IMAGE_LIFECYCLE_WORKER_TOKEN');
    if (suppliedWorkerToken !== null
        && (!configuredWorkerToken || !constantTimeTextEqual(configuredWorkerToken, suppliedWorkerToken))) {
      return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
    }

    let body;
    try { body = await req.json(); } catch { return fail('INVALID_REQUEST', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('INVALID_REQUEST', 400);

    const supabaseUrl = getEnv('SUPABASE_URL');
    const serviceRoleKey = getEnv('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) return fail('STORAGE_UPLOAD_FAILED', 503);
    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    if (suppliedWorkerToken !== null) {
      if (Object.keys(body).length > 0) return fail('INVALID_REQUEST', 400);
      return runScheduledReconciliation({ supabase, logger });
    }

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
      logger.warn('[SEC.3] image lifecycle rate limit failed', safeCode(rateLimit.error?.code, 'RATE_LIMIT_FAILED'));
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
        .select('object_path, purpose, license_id, status')
        .eq('license_key_hash', licenseKeyHash)
        .eq('license_id', actorContext.license_id)
        .in('object_path', objectPaths);
      if (lookup.error || !Array.isArray(lookup.data)) return fail('STORAGE_UPLOAD_FAILED', 503);
      const authorizedPaths = lookup.data
        .filter((row) => LOCALLY_RETAINABLE_PURPOSES.includes(row.purpose)
          && allowedPurpose(actorContext, row.purpose)
          && ['retained', 'committed'].includes(row.status))
        .map((row) => row.object_path);
      if (authorizedPaths.length > 0) {
        await writeLifecycleAudit(supabase, {
          licenseKey,
          deviceFingerprint,
          actorSessionToken,
          actorContext,
          purpose: 'product-image',
          status: 'authorized',
          metadata: { lifecycle_action: 'protect_local_pending_products', protected_count: authorizedPaths.length }
        }, logger);
      }
      return ok({ protected: authorizedPaths.length });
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
          || !LOCALLY_RETAINABLE_PURPOSES.includes(lookup.data.purpose)
          || !allowedPurpose(actorContext, lookup.data.purpose)) {
        return fail('STORAGE_UPLOAD_NOT_ALLOWED', 403);
      }
      if (!['retained', 'committed'].includes(lookup.data.status)) return fail('STORAGE_UPLOAD_NOT_ALLOWED', 409);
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
      p_limit: RECONCILIATION_BATCH_LIMIT
    });
    if (claimed.error || !Array.isArray(claimed.data)) {
      logger.warn('[SEC.3] image lifecycle claim failed', safeCode(claimed.error?.code, 'CLAIM_FAILED'));
      return fail('STORAGE_UPLOAD_FAILED', 503);
    }

    const counts = await reconcileClaims(supabase, claimed.data, {
      licenseKey, deviceFingerprint, actorSessionToken, actorContext, logger
    });
    return ok({ reconciled: claimed.data.length, removed: counts.removed, absent: counts.absent, uncertain: counts.uncertain });
  };
}
