// Display-only labels. Keep repository and runtime states unchanged.
export const getCashStatusLabel = (status) => {
  if (status === 'open') return 'abierta';
  if (status === 'closed') return 'cerrada';
  return status;
};
