import { getActorSessionToken } from '../supabase';

// Bind deferred upload results to this actor session without retaining its token.
export async function getEcommerceSiteBuilderActorFingerprint() {
  try {
    const token = await getActorSessionToken();
    if (!token || !globalThis.crypto?.subtle) return null;
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}
