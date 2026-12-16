import { reconcileStaleImageUploads } from '../storage/imageUploadService';

/**
 * Backward-compatible call site for existing screens. Product upload rows are
 * protected by the backend before signed credentials are issued, so reading
 * the potentially large offline catalog is not required for branding cleanup.
 * Eventual cleanup is also driven independently by the scheduled server worker.
 */
export async function reconcileLocalProductImageUploads({ licenseKey }) {
  if (!licenseKey) return { success: false, skipped: 'license_required' };
  return reconcileStaleImageUploads({ licenseKey });
}
