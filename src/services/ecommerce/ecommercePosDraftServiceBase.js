export * from './ecommercePosDraftShared';

export async function retryReleaseEcommerceDraft(args = {}) {
  const preparation = await import('./ecommercePosDraftPreparation');
  return preparation.retryReleaseEcommerceDraft(args);
}

export async function prepareEcommerceOrderPosDraft(args = {}) {
  const preparation = await import('./ecommercePosDraftPreparation');
  return preparation.prepareEcommerceOrderPosDraft(args);
}
