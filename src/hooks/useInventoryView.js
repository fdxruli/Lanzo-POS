import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { inventoryContext, readInventoryView } from '../services/products/inventoryView';

export function useInventoryView(ids, revision = null) {
  const context = inventoryContext();
  const scope = useMemo(() => ({ ids, context, revision }), [ids, context, revision]);
  const [retry, setRetry] = useState(null);
  const attempt = retry?.scope === scope ? retry : null;
  const view = useLiveQuery(async () => {
    if (!ids.length) return null;
    const attempts = attempt ? 1 : 2;
    for (let index = 0; index < attempts; index++) {
      try {
        const snapshot = await readInventoryView(ids, context);
        return snapshot && { ...snapshot, scope, attempt };
      } catch {
        if (context !== inventoryContext()) return null;
      }
    }
    return { error: true, scope, attempt };
  }, [scope, attempt]);

  const current = view?.scope === scope && view.attempt === attempt ? view : null;
  useEffect(() => {
    if (!current?.error || attempt?.automatic) return;
    const timer = setTimeout(() => {
      if (context === inventoryContext()) setRetry({ scope, automatic: true });
    }, 400);
    return () => clearTimeout(timer);
  }, [attempt, context, current, scope]);

  if (!current?.error) return current;
  return {
    error: true,
    retry: () => {
      if (context === inventoryContext()) setRetry({ scope });
    }
  };
}
