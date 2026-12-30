const bytesToHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

// This digest is only a local cache key. Requests still use the captured
// credentials and the backend remains the authority for every operation.
export async function getEcommerceSiteBuilderAuthorityFingerprint({
  portalId,
  authorizationContext,
  actorHandle
} = {}) {
  if (!globalThis.crypto?.subtle?.digest || !authorizationContext || !actorHandle) return null;

  const scope = JSON.stringify([
    portalId || null,
    authorizationContext.p_license_key || null,
    authorizationContext.p_device_fingerprint || null,
    authorizationContext.p_security_token || null,
    authorizationContext.p_staff_session_token || null,
    actorHandle.actorKey || null,
    actorHandle.sessionId || null,
    actorHandle.generation ?? null,
    actorHandle.deviceRef || null,
    actorHandle.tenant?.opaqueId || null,
    actorHandle.tenant?.generation ?? null
  ]);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
  return bytesToHex(new Uint8Array(digest));
}
