// A plan label is metadata, not an entitlement. In particular, a valid Free
// license remains Free and a Pro label grants no individual capability.
export const resolveCommercialTier = (license = {}) => {
  const raw = license?.plan_code || license?.plan?.code || license?.plan ||
    license?.subscription_plan || license?.product_code || license?.details?.plan_code || license?.details?.plan?.code || '';
  switch (String(raw).trim().toLowerCase()) {
    case 'free_trial':
    case 'free': return 'free';
    case 'pro_monthly':
    case 'pro': return 'pro';
    case 'basic_monthly':
    case 'basic': return 'legacy';
    default: return 'unknown';
  }
};
