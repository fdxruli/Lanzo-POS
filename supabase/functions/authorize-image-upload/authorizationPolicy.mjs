// Most image purposes map to one permission contract. business-logo is handled
// separately because both the general profile and store portal use it.
const STAFF_PURPOSE_PERMISSIONS = Object.freeze({
  'product-image': ['products'],
  'category-image': ['products'],
  'restaurant-item-image': ['products'],
  'business-cover': ['settings', 'ecommerce']
});

const VALID_PURPOSES = new Set([
  'business-logo',
  ...Object.keys(STAFF_PURPOSE_PERMISSIONS),
  'profile-image',
  'misc'
]);

function hasPermission(permissions, permission) {
  return (
    permissions !== null
    && typeof permissions === 'object'
    && !Array.isArray(permissions)
    && Object.hasOwn(permissions, permission)
    && permissions[permission] === true
  );
}

function hasBusinessLogoPermission(permissions) {
  // Business profile persistence requires settings_data. Ecommerce portal
  // persistence requires both settings and ecommerce. Match either server
  // writer contract; a legacy client UI fallback alone does not grant upload.
  if (hasPermission(permissions, 'settings_data')) return true;

  const ecommercePortalSettings = hasPermission(permissions, 'settings')
    && hasPermission(permissions, 'ecommerce');

  return ecommercePortalSettings;
}

/**
 * Apply the trusted actor permission contract to an image upload purpose.
 *
 * The caller must pass actor context returned by the canonical server-side
 * session validator. Client supplied actor or permission values are never used.
 */
export function authorizeImageUploadPurpose({
  actorType,
  deviceMode,
  actorPermissions,
  effectiveFeatures,
  purpose
} = {}) {
  if (!VALID_PURPOSES.has(purpose)) {
    return { allowed: false, reason: 'UPLOAD_PURPOSE_INVALID' };
  }

  const actor = typeof actorType === 'string' ? actorType.toLowerCase() : '';
  const mode = typeof deviceMode === 'string' ? deviceMode.toLowerCase() : '';
  const modeMatchesActor = (
    mode === 'shared'
    || (mode === 'admin_only' && actor === 'admin')
    || (mode === 'staff_only' && actor === 'staff')
  );

  if (!modeMatchesActor || !['admin', 'staff'].includes(actor)) {
    return { allowed: false, reason: 'ACTOR_CONTEXT_INVALID' };
  }

  if (
    purpose === 'business-cover'
    && (
      effectiveFeatures === null
      || typeof effectiveFeatures !== 'object'
      || Array.isArray(effectiveFeatures)
      || !Object.hasOwn(effectiveFeatures, 'ecommerce_branding_customization')
      || effectiveFeatures.ecommerce_branding_customization !== 'advanced'
    )
  ) {
    return { allowed: false, reason: 'IMAGE_PURPOSE_CAPABILITY_DISABLED' };
  }

  // Admin owner sessions retain their existing ability to upload all known
  // purposes. Canonical actor validation already proved the active session.
  if (actor === 'admin') {
    return { allowed: true, reason: 'ADMIN_OWNER' };
  }

  const requiredPermissions = STAFF_PURPOSE_PERMISSIONS[purpose];
  if (purpose === 'business-logo' && hasBusinessLogoPermission(actorPermissions)) {
    return { allowed: true, reason: 'STAFF_PERMISSION' };
  }
  if (!requiredPermissions) {
    // No app caller or scoped permission contract currently authorizes these
    // generic/profile purposes for Staff.
    return { allowed: false, reason: 'UPLOAD_PURPOSE_PERMISSION_DENIED' };
  }

  if (!requiredPermissions.every((permission) => hasPermission(actorPermissions, permission))) {
    return { allowed: false, reason: 'UPLOAD_PURPOSE_PERMISSION_DENIED' };
  }

  return { allowed: true, reason: 'STAFF_PERMISSION' };
}
