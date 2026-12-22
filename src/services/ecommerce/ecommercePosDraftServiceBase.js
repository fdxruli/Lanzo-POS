export * from './ecommercePosDraftShared';

export async function retryReleaseEcommerceDraft(args = {}) {
  const preparation = await import('./ecommercePosDraftPreparation');
  return preparation.retryReleaseEcommerceDraft(args);
}

export async function prepareEcommerceOrderPosDraft(args = {}) {
  let preparation;
  try {
    preparation = await import('./ecommercePosDraftPreparation');
  } catch {
    throw new Error('No se pudo cargar la preparación del pedido en Punto de Venta. Recarga la página y vuelve a intentarlo.');
  }
  return preparation.prepareEcommerceOrderPosDraft(args);
}
