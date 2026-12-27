import { useLiveQuery } from 'dexie-react-hooks';
import { inventoryContext, readInventoryView } from '../services/products/inventoryView';

export function useInventoryView(ids, revision = null) {
  const context = inventoryContext();
  const view = useLiveQuery(async () => {
    if (!ids.length) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const snapshot = await readInventoryView(ids, context);
        return snapshot && { ...snapshot, ids, context, revision };
      } catch {
        if (attempt) return { error: true, ids, context, revision };
      }
    }
  }, [ids, context, revision]);
  return view?.ids === ids && view.context === context && view.revision === revision ? view : null;
}
