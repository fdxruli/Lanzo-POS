import { create } from 'zustand';

// The financial PWA fixture does not exercise dashboard statistics. Keep this
// unrelated worker out of the isolated entry while retaining the real app
// bootstrap, service worker, checkout and financial recovery modules.
export const useStatsStore = create(() => ({
  stats: {},
  loading: false,
  error: null,
  loadStats: async () => {},
  forceRecalculate: async () => {},
  adjustInventoryValue: async () => {},
}));
