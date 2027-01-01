// Synthetic QA only. Existing database, two supplier stores, one read snapshot.
// Fail closed outside the measured range. Never open a missing tenant database.
let connection;
let binding;
const req = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
async function read({ dbName, token, index, term, options }) {
  if (!connection) {
    const open = indexedDB.open(dbName);
    open.onupgradeneeded = () => open.transaction.abort();
    connection = await req(open);
    binding = token;
    connection.onversionchange = () => {
      connection.close();
      self.close();
    };
  }
  if (connection.name !== dbName || token !== binding || !['barcode', 'normalizedName'].includes(index))
    throw Error();
  const size = options.pageSize;
  const after = options.after;
  if (
    !Number.isInteger(size) ||
    size < 1 ||
    size > 50 ||
    typeof term !== 'string' ||
    !term.length ||
    (after &&
      (after.index !== index ||
        after.query !== term ||
        typeof after.id !== 'string' ||
        !after.key.startsWith(term)))
  )
    throw Error();
  const trace =
    import.meta.env.VITE_QA_SUPPLIER_TRACE === '1'
      ? { index, start: performance.timeOrigin + performance.now() }
      : undefined;
  const tx = connection.transaction(['supplier_price_lists', 'supplier_price_offers'], 'readonly');
  const done = new Promise((ok, fail) => {
    tx.oncomplete = ok;
    tx.onabort = fail;
  });
  done.catch(() => {});
  const lists = await req(tx.objectStore('supplier_price_lists').index('status').getAll('published', 33));
  if (trace) trace.first = performance.timeOrigin + performance.now();
  if (lists.length > 32) throw Error();
  const idx = tx.objectStore('supplier_price_offers').index('[listId+' + index + ']');
  const rows = [];
  const cmp = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
  const compare = (a, b) => cmp(a.offer[index], b.offer[index]) || cmp(a.offer.id, b.offer.id);
  await Promise.all(
    lists.map(async (list) => {
      const lower = [list.id, after?.key ?? term];
      const upper = [list.id, index === 'barcode' ? term : term + '\uffff'];
      const range = IDBKeyRange.bound(lower, upper);
      const part = await req(idx.getAll(range, size + 1));
      let visible = part.filter((o) => !after || o[index] !== after.key || o.id > after.id);
      if (visible.length < part.length && part.length === size + 1) {
        visible = [];
        await new Promise((ok, fail) => {
          const seek = idx.openCursor(range);
          seek.onerror = fail;
          seek.onsuccess = () => {
            const c = seek.result;
            if (!c) return ok();
            if (c.key[1] === after.key && c.primaryKey < after.id) return c.continuePrimaryKey(lower, after.id);
            if (c.key[1] !== after.key || c.primaryKey !== after.id) visible.push(c.value);
            if (visible.length > size) return ok();
            c.continue();
          };
        });
      }
      for (const o of visible) rows.push({ offer: o, list });
      rows.sort(compare);
      rows.length = Math.min(rows.length, size + 1);
    })
  );
  await done;
  const more = rows.length > size;
  if (more) rows.pop();
  const last = rows.at(-1)?.offer;
  if (trace) trace.end = performance.timeOrigin + performance.now();
  return {
    trace,
    hasNextPage: more,
    nextCursor: more ? { index, query: term, key: last[index], id: last.id } : null,
    rows: rows.map(({ list, offer: o }) => ({
      list: { supplierId: list.supplierId, status: list.status, filename: list.filename },
      offer: {
        id: o.id,
        barcode: o.barcode,
        description: o.description,
        finalPrice: { amount: o.finalPrice.amount },
        currency: o.currency
      }
    }))
  };
}
self.onmessage = async ({ data }) => {
  const { token, requestId } = data;
  try {
    self.postMessage({ token, requestId, result: await read(data) });
  } catch {
    self.postMessage({ token, requestId, error: true });
  }
};
