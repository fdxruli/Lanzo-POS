# LOY-FIX-R3 — ciclo de checkout, recuperación durable y confiabilidad residual

## Alcance y resultado

Esta corrección atiende las incidencias de `AUD-FINAL-PROD-R3 — Relanzamiento 920dea3`. Conserva los contratos de PR #624 (FUNCTIONAL PASS), FIN01 v1, ActorRuntime, reserva de inventario, recuperación de recibos, Store por `sourceProductId` y separación de autoridad económica. No agrega una migración ni crea operaciones económicas en producción.

La base efectiva al reconciliar esta candidata fue `871929afdaf99438263101682d72ef4ac594ee72`; el ledger productivo consultado de solo lectura tenía 381 migraciones hasta `20261203213000`, con F02 y los RPC ecommerce/FIN01 efectivos. La aceptación integrada final se ejecutó sobre esa base, en PostgreSQL 17 descartable, con el flujo real de `PosPage`, `usePos`, `PosPageContent`, `EcommercePosConversionPanel` y `PaymentModal`; el callback de confirmación, el gate ecommerce, la negociación FIN01 v1, el escritor SQL y el recibo no se sustituyeron por invocaciones directas o mocks. El negocio fue sintético y usó el protocolo equivalente a `FARMACIA MUSE QA` (protocolo 1).

## Causa reproducida y corrección

La congelación combinaba dos fallas del ciclo de vida:

1. Confirmación o cierre que alcanzaba un dueño obsoleto devolvía `staleAttempt` sin mostrar un resultado perceptible. El modal y el callback se originaban en snapshots de render distintos; Cancelar y Escape no resolvían de forma visible la propiedad del mismo pedido e intento.
2. Cuando FIN01 ya había recibido una llamada, el gate ecommerce convertía un resultado sin recibo visible en `ECOMMERCE_SALE_VERIFICATION_PENDING`. El checkout canónico trataba ese resultado como un fallo ordinario. Su limpieza final podía borrar el borrador ecommerce abierto y liberar la única entrada a recuperación, aunque FIN01 conservaba una intención protegida y la reserva remota seguía activa.

El recorrido sintético reprodujo la segunda falla con una pérdida de transporte antes del despacho: la intención FIN01 quedó `BLOCKED`, con `dispatchAttemptCount=1`, sin venta ni recibo y con la reserva aún `reserved`; en la candidata, ese intento conserva el lock local y durable, su claim e importes y ofrece la verificación de FIN01. La identidad de claim se toma del snapshot ecommerce aceptado, que es la referencia durable; si la identidad no puede reconciliarse, el sistema falla cerrado, mantiene la fila bloqueada y no asocia la intención a otro actor.

La propiedad del modal se expresa como pareja inmutable de pedido e intento canónico. Confirmar, Cancelar y Escape validan esa pareja; un resultado obsoleto queda visible y manejable sin afectar a la orden que tomó su lugar. La cancelación solo libera antes del despacho y cuando no existe intención financiera. Timeout, expiración de reserva o recibo ausente no son rechazo autoritativo ni autorizan liberar.

La hidratación prioriza la fila durable protegida frente a un borrador local antiguo. Se conservan identidad ecommerce, claim, snapshot de productos y precios, importes aceptados, actor/tenant, intento, clave FIN01 y estado de recuperación. El recovery consulta el mismo hash y la misma clave. Un recibo confirmado con finalización pendiente vuelve a ejecutar solo la finalización ecommerce; no vuelve a llamar al escritor de venta.

## Evidencia integrada

Evidencia de corrida: `lab35/ecommerce-pos/loy-r3-ecommerce-pos.json`, adjunta por el workflow de aceptación de checkout. Resultado: **PASS**, PostgreSQL 17 y protocolo FIN01 activo 1.

| Recorrido | Resultado observado |
| --- | --- |
| Pedido Store preparado → reserva y claim → borrador POS → `PosPage`/`PaymentModal` → Confirmar Pago → gate ecommerce → FIN01 v1 → escritor PostgreSQL → recibo → pedido convertido | PASS. Una venta, un pago de $10, un movimiento de efectivo, un movimiento de inventario, decremento físico 17→16, compromiso consumido 1→0 y un evento de creación y uno de consumo de reserva. `operationCount=1`. |
| Callback de modal obsoleto | PASS. Resultado visible; no invoca escritor ni afecta el lock del intento vigente. |
| Cancelar antes del despacho | PASS. Pedido y reserva siguen coherentes; el escritor no se invoca. |
| Escape antes del despacho | PASS. Usa la misma liberación segura de Cancelar; el escritor no se invoca. |
| Recarga durante prepayment | PASS. Reaparecen el mismo pedido, intento, claim, líneas, precios e importes; se ofrece recuperación. |
| Venta confirmada con finalización ecommerce pendiente | PASS. La recuperación convierte el pedido y consume la reserva usando solo la finalización; no reenvía el cobro ni crea una segunda venta. |
| Resultado FIN01 indeterminado | PASS. Una sola llamada al transporte, marcada no despachada en el fallo sintético; se conserva el lock durable, la reserva remota y la intención para revisión. No hay venta ni recibo inventados. |

El fixture SQL ejecuta los contratos de preparación, claim, reserva y venta. La prueba de navegador cruza esos datos con los componentes y hooks reales; no compone un fixture de UI independiente de PostgreSQL.

## Incidentes históricos EC-00000203 y EC-00000204

Consulta exclusivamente de lectura. Ambos continúan **INDETERMINADOS Y PROTEGIDOS**. La evidencia disponible muestra pedidos aceptados/preparados de $25, claims existentes y ningún intento de conversión vinculado, clave, hash, venta, cobro, recibo FIN01 o movimiento de inventario. Sus reservas pasaron por `reserved` y `fulfillment_held` y vencieron. No se ejecutó SQL correctivo, no se reenviaron pedidos y no se modificó evidencia histórica. La terminal original no estuvo disponible, por lo que el despacho material no se puede descartar solo por ausencia de venta visible.

| Pedido | Clasificación | Acción soportada |
| --- | --- | --- |
| EC-00000203 (`b786c518-223c-4bed-a3f4-357ffc4ef3f2`) | Resultado indeterminado; sin venta/recibo comprobables; protección conservada | Verificar en la terminal original y con el operador autorizado; no reenviar ni liberar por expiración. |
| EC-00000204 (`9811e52e-90cc-4c38-a92d-3a169b8a6bda`) | Resultado indeterminado; sin venta/recibo comprobables; protección conservada | Verificar en la terminal original y con el operador autorizado; no reenviar ni liberar por expiración. |

La candidata no declara resueltos individualmente estos incidentes.

## Respaldo automático al cierre de caja

`CajaPage` separa un cierre confirmado y cuadrado del resultado posterior del respaldo. Presenta el error concreto y los pasos soportados para los errores conocidos de lock de sesión, permiso, negocio/actor y worker; la cobertura parcial informa las intenciones protegidas excluidas. No se ejecutó restauración.

No se pudo identificar la causa puntual del aviso observado por Muse porque no está disponible el log de la terminal original. La evidencia de que el cierre financiero sí terminó correctamente se conserva separada del respaldo fallido; por eso el aviso no cambia el estado de la caja ni presenta el cierre como fallido.

## Historial y observaciones secundarias

- El historial de cliente deja de recortar el ledger a ocho movimientos y presenta todas las filas en una región desplazable y accesible por teclado. Se conserva la autoridad de devolución existente. Prueba focalizada con diez movimientos: PASS.
- Se registraron la duplicación transitoria de “Historial de cortes”, el aviso de sincronización incompleta del directorio Cloud y los toggles de ticker/Lanzo Bot nuevamente activos. No hay una causa reproducible que justifique otro cambio en esta intervención.
- El registro mantiene R2-CRE-08, R2-FAR-02 y R2-STO-07 como **FUNCTIONAL PASS** de PR #624. #620 conserva su documentación histórica única; #625 se consolida con este registro y roadmap cuando LOY-FIX-R3 se fusione.

## Validación y aceptación de Store

- Pruebas focalizadas afectadas y dependencias de main: 15 archivos, 185 pruebas PASS.
- `npm run build`: PASS; postbuild verificó 29 recursos de arranque y 5 recursos del bot con 27 dependencias estáticas.
- `npm run build:store`: PASS.
- PWA actual: 3,677,848 bytes de precache, 37 JavaScript, recurso mayor de 941,520 bytes. Límites vigentes: 6,130,133 bytes, 48 JavaScript y 1,450,285 bytes por recurso.
- `eslint`, `node --check` del runner y `git diff --check`: PASS.
- Sin migración nueva. F02 y los contratos financieros instalados se conservan.
- La aceptación manual focalizada de Muse es posterior al despliegue; Codex no inició Muse. LOY-01 no se implementa.

## Matriz mínima para Muse

| Criterio | Resultado técnico | Aceptación de tienda |
| --- | --- | --- |
| Confirmación ecommerce muestra el resultado y genera una sola venta/cobro | PASS integrado con protocolo 1 y PostgreSQL | Verificar en Store/Muse después del despliegue |
| Cancelar y Escape antes del despacho | PASS integrado | Confirmar cierre y reserva sin cobro |
| Recarga durante prepayment conserva identidad, claim, snapshot e importes | PASS integrado | Confirmar reapertura del mismo intento protegido |
| Recibo confirmado con finalización pendiente | PASS integrado, sin reenviar venta | Confirmar estado final del pedido |
| Resultado indeterminado | PASS integrado, lock y reserva protegidos | Verificar la acción “Verificar o recuperar FIN01”; no repetir el cobro |
| Respaldo al cierre | Mensaje clasificado; causa original pendiente por falta del log | Confirmar el código/motivo visible en la terminal |
| Historial de cliente con ocho o más movimientos | PASS automatizado | Verificar lectura y desplazamiento del ledger |
