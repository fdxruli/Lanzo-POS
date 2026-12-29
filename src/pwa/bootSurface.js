// React 19 detaches callback refs when a Suspense tree hides or unmounts.
const surface = kind => node => node ? globalThis.window?.lanzoSurface?.(node, kind) : undefined;
export const recoverySurface = surface('recovery');
export const authSurface = surface('auth');
export const operationalSurface = surface('operational');
export const protectedSurface = surface('protected');
