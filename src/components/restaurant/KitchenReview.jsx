import { useEffect, useRef, useState } from 'react';
import { getKitchenOrdersForReview } from '../../services/restaurant/localKitchenService';

// Read-only: the record itself is never changed or reassigned here.
export default function KitchenReview() {
  const [open, setOpen] = useState(false);
  const [orders, setOrders] = useState([]);
  const [error, setError] = useState('');
  const request = useRef(0);
  useEffect(() => () => { request.current += 1; }, []);
  const toggle = async () => {
    const sequence = ++request.current;
    if (open) { setOpen(false); setOrders([]); return; }
    setOpen(true);
    setError('');
    try {
      const rows = await getKitchenOrdersForReview();
      if (sequence === request.current) setOrders(rows);
    } catch {
      if (sequence === request.current) { setOrders([]); setError('No se pudieron consultar las comandas para revisión.'); }
    }
  };
  return <section className="kds-container" aria-label="Comandas por verificar">
    <button type="button" onClick={toggle} aria-expanded={open}>Comandas por verificar</button>
    {open && <div>
      <p>Estas comandas requieren verificar su origen. Solo se pueden consultar.</p>
      {error && <p role="alert">{error}</p>}
      {!error && orders.length === 0 && <p>No hay comandas por verificar.</p>}
      {orders.map(order => <article key={order.id}>
        <strong>{order.tableData || 'Comanda'} · {order.timestamp || order.id}</strong>
        <p>Estado registrado: {order.fulfillmentStatus}</p>
        <ul>{(order.items || []).map((item, index) => <li key={index}>{item.quantity ?? item.qty} × {item.productName || item.name || 'Producto'}</li>)}</ul>
      </article>)}
    </div>}
  </section>;
}
