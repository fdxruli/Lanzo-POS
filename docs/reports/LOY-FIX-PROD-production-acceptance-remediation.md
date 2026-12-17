# LOY-FIX-PROD — remediación de la aceptación productiva

**ACTIVATED AND MERGED — READY FOR DIFFERENTIAL MUSE QA.** PR #621 se fusionó después de aprobar el HEAD exacto. La migración fijada se aplicó por el workflow canónico y el catálogo productivo quedó verificado. La QA diferencial de Muse continúa pendiente; el incidente original se conserva como **ACTIVE INCIDENT — AUTHORITATIVE EVIDENCE PENDING**.

## Baseline verificado

- Repositorio `fdxruli/Lanzo-POS`. BASE inicial `45c047c5952d7c0787b77884f890495c44a85839`. El HEAD aprobado fue `44915ef84cd5c0c1cdc343e6aaa9c6b24ad43090`; PR #621 se fusionó en `e3293158da65e9b8a3924247dea86b172e0911a2`.
- Los gates obligatorios aprobaron el HEAD exacto; no se repitieron los workflows manuales ya aprobados sin cambio funcional.
- La migración `20261202220000_loy_fix_prod_checkout_discount.sql`, SHA-256 `e90cdf61023c25aaf3a106620bfd17eb32536da772cfe22523e8c08bba33ef09`, quedó aplicada por `loy_fix_prod`.
- POS y Store Production están `READY` para el merge SHA; `lanzo-pos.vercel.app` y `lanzo-store.vercel.app` responden HTTP 200.
- El ledger productivo pasó de 376 a 377 versiones, termina en `20261202220000` y no perdió ni añadió versiones distintas de la autorizada.
- Se revisó el PDF de Muse. El IndexedDB de la terminal original sigue sin acceso.

## Incidente activo — MUSE-FINAL-P0-001

Estado informado por Muse: BLOCKED / PENDING. La consulta de solo lectura confirmó un ticket de soporte en espera, con un mensaje y sin respuesta, adjunto, hash ni código de rollback registrado. Las referencias visibles no identificaron una fila en el ledger FIN01. Siguen pendientes la clave y el hash efectivos, el recibo o rechazo originales y el lease de la terminal. La ausencia visible de un folio no acredita rollback. La operación no se reenvió ni se modificó en producción.

El reconocimiento original de `SERVER_ROLLBACK` requiere el código y detalle explícitos del rechazo de cliente Cloud, una sola expedición y ausencia de respuesta confirmada. La liberación posterior verifica la vinculación con el pedido y la autoridad de recuperación. El resultado sintético del descuento no proporciona evidencia para cambiar el estado de la operación de Muse.

## Hallazgos y verificación diferencial

| ID | Severidad | Evidencia y estado | Escenario diferencial para Muse tras la liberación |
| --- | --- | --- | --- |
| MUSE-FINAL-P0-001 | P0 | BLOCKED. Operación original sin recibo ni rechazo autoritativo verificado. El escritor aislado acredita el rechazo por motivo y cero efectos. Dexie comprueba liberación con detalle exacto y mantiene la protección ante un rechazo sin detalle. PASS en Chromium. Recarga del pedido protegido, verificación, liberación atómica sin reenvío y nueva confirmación con identidad distinta. | Resolver el intento original por la vía autorizada y comprobar que un estado indeterminado sigue protegido. |
| MUSE-FINAL-P1-001 | P1 | PASS focalizado. PaymentModal y el mapper mantienen dos pagos en una única solicitud. El escritor FIN01 confirma $150, aplica $50 en caja y descuenta una unidad. El recibo se recupera con la misma clave. La cancelación revierte $50 y restituye una unidad. | Una venta de $150 con $50 en efectivo y $100 en tarjeta, cambio y cancelación por medio. |
| MUSE-FINAL-P1-002 | P1 | PASS focalizado en PostgreSQL aislado. La definición efectiva de `private.r2b_authorize_sale_financial_request_v1` usaba el descuento acumulado como descuento global si faltaba el objeto global. La migración limita el fallback legacy a operaciones sin descuentos aplicados por partida. PASS del mapper y escritor FIN01 con importes de $90 y $81. Caja, inventario, recibo y reconsulta conciliados en el fixture. | Individual fijo y porcentual, global y combinación. Motivo libre, motivo vacío y permisos. Conciliar $100 − $10 = $90 con un solo movimiento. |
| MUSE-FINAL-P1-003 | P1 | PASS en DOM. El payload ligado prevalece sobre un carrito de $100 y conserva $90, motivo y ambas referencias. PASS en Chromium tras recarga del pedido original sintético. | Verificar importes, identidades, cliente y pago después de recarga y reinicio. |
| MUSE-FINAL-P2-001 | P2 | PASS focalizado. El catálogo aplica stock vendible de lotes vigentes para producto farmacéutico con expiración estricta. El RPC de pedidos valida el mismo stock y la cantidad acumulada por publicación. Una lectura de producción reprodujo el producto QA publicado como disponible con expiración STRICT y cero lotes vigentes. Casos aislados vigentes, hoy, vencidos, agotados e ilimitados. Checkout Store completo pendiente. | Lotes vigentes, vencidos, agotados, límite de fecha y stock ilimitado válido. |
| MUSE-FINAL-P2-002 | P2 | PASS focalizado en DOM. La transición a Estadísticas omitía el parámetro y podía volver a depender de un valor anterior de sessionStorage. El enlace ahora especifica la pestaña y conserva los demás parámetros. Aceptación en navegador pendiente. | Historial y Papelera hacia Estadísticas Clave, regreso y contexto. |
| MUSE-FINAL-P2-003 | P2 | La definición efectiva ya emite el importe bruto y conserva cero explícito para el mismo alcance. El código actual distingue el importe y el dato ausente. No se ha reproducido el importe en blanco observado por Muse. Se muestra desglose inicial por medio solo cuando cuadra con cobertura confirmada. Aceptación del caso visual pendiente. | Distinguir importe, cero y dato ausente. Conciliar bruto, neto y cancelado para el mismo alcance. |
| MUSE-FINAL-P2-004 | P2 | Producción guarda costo NOT NULL con valor predeterminado cero. El formulario registra si hubo un costo capturado y conserva ese dato al sincronizar. ProductList muestra margen 100 % para cero acreditado y Sin dato si falta evidencia. Los ceros legacy sin procedencia requieren confirmación del operador. | Comparar coste cero persistido y coste desconocido. |
| MUSE-FINAL-P2-005 | P2 | Navbar montaba dos campanas Cloud con el mismo estado global y ambas abrían portales en document.body. La campana de menú móvil controla el mismo panel único. Validación visual pendiente. | Verificar clics y foco en escritorio y móvil. |
| MUSE-FINAL-P3-001 | P3 | Una lectura de producción confirmó ambas direcciones configuradas con valores diferentes. La dirección pública procede del portal ecommerce y Datos del negocio usa companyProfile. El panel aclara dónde se configura la dirección publicada. Se preservan ambas configuraciones. | Comparar POS y Store con la configuración efectiva. |
| MUSE-FINAL-P3-002 | P3 | OrderSummary muestra el lote del fabricante o SKU. La recepción sin referencia se identifica como Lote automático y conserva el ID interno. | Revisar referencias de lote con y sin nombre. |
| MUSE-FINAL-P3-003 | P3 | El historial Cloud incluye partidas y medios desde sus tablas autoritativas. SalesHistory muestra importes, descuentos, recibido y cambio cuando existen. Datos legacy ausentes quedan sin reconstruir. | Comparar recibo y detalle de una venta actual y una legacy. |

## Evidencia focalizada

`supabase/migrations/20261202220000_loy_fix_prod_checkout_discount.sql` ajusta el autorizador compartido, identifica el rechazo de motivo, protege la disponibilidad farmacéutica de Store y amplía el snapshot del historial. Conserva la normalización de motivos, los controles de permiso y la comparación posterior del descuento acumulado contra los importes autorizados. La huella de la definición efectiva protege contra drift.

- **PASS**. Con PGlite aislado, la rama SQL extraída de la definición efectiva reproduce `DISCOUNT_REASON_REQUIRED` con subtotal sintético $100, descuento individual $10 con motivo libre y descuento global nulo. Tras la migración, la misma rama calcula $90.
- **PASS**. Casos focalizados sin descuento, individual porcentual, global porcentual, combinación, fallback global legacy con motivo, motivo vacío, porcentaje inválido, permiso denegado y rechazo ante drift. La prueba ejecutó la normalización efectiva y la rama SQL de descuentos. El fixture PostgreSQL 17.6 con el mapper real reconcilió los escritores de contado con inventario y la cancelación mixta.
- **PASS**. El fixture del escritor FIN01 ejecutó los casos de línea, combinación, rechazo y pago mixto, con recibos y ausencia de segundos efectos. El recorrido FIN01 en Chromium también aprobó. La validación manual de Store y reportes en producción sigue pendiente.
- **PASS focalizado**. Se preparó el paquete privado `loy_fix_prod` con las 376 versiones previas y el SHA-256 de la única migración candidata. Pasaron las 16 pruebas del overlay compartido, la preparación local seleccionó una sola versión y el parser CLI aprobó. El SQL corregido quedó fijado en `e90cdf61023c25aaf3a106620bfd17eb32536da772cfe22523e8c08bba33ef09`.

- **PASS focalizado en PostgreSQL 17.6 aislado**. El archivo completo de migración modificado aplicó dentro de una sola transacción tras restaurar las definiciones productivas protegidas. La disponibilidad farmacéutica de Store exige `expiry_date` finita y vigente en UTC, igual que la autoridad efectiva de Farmacia; `alert_target_date` por sí sola no habilita la venta. Pasaron lotes con caducidad de hoy y futura (stock acumulado), vencidos, agotados y sin `expiry_date` con alerta futura; el producto no rastreado conserva el resultado sin contrato de stock farmacéutico. El historial devolvió partidas y pagos, retuvo nulos históricos y arreglos vacíos, y respetó filtros de producto/medio de pago y aislamiento entre licencias. La consulta de solo lectura no encontró publicaciones productivas afectadas.

## Liberación canónica y verificación posterior · 2026-12-02

- DRY_RUN [46988427413](https://github.com/fdxruli/Lanzo-POS/actions/runs/46988427413) aprobó sobre el SHA exacto `e3293158da65e9b8a3924247dea86b172e0911a2`, con paquete `loy_fix_prod`, versión esperada `20261202220000`, un único pendiente, cero versiones remotas fuera del overlay y parser CLI aprobado.
- APPLY [46990338587](https://github.com/fdxruli/Lanzo-POS/actions/runs/46990338587) terminó `success` con confirmación `APPLY 20261202220000`. La verificación posterior informó 377 versiones: baseline de 376 más la única versión `20261202220000`, cero retiradas, cero adicionales y cero pendientes dentro del overlay.
- El workflow usó Supabase CLI `2.79.0`; el runner ejecuta cada archivo y su alta del ledger en un `ExecBatch` implícitamente transaccional ([fuente versionada](https://github.com/supabase/cli/blob/v2.79.0/pkg/migration/file.go#L75-L88)). La migración única y su versión quedaron aplicadas en esa transacción.
- La inspección de catálogo encontró las seis funciones pertinentes con owner `postgres`, `search_path = ''`, ACL conservadas y `SECURITY DEFINER` conservado donde correspondía. Los fingerprints efectivos son: normalizador `247b584b3c953e917d87cf98a629d26f`, autorizador `2214cc204c85294d8e256d2560fdb456`, historial `15b2b6c206b538f7ea242b725b09fe9c`, helper farmacéutico `4c34b77293804c3f6b41c5c411d2b93b`, disponibilidad pública `260368905b1bf7e92b65f5f350fc9384` y creación de pedidos `6979e5fbfda8fbcec30c6e1962c2fb9c`.
- El helper de Store usa lotes con `expiry_date` finita y vigente en UTC; una fecha de alerta sola no habilita stock. Se verificaron los marcadores del autorizador, del rollback FIN01, de partidas y pagos del historial, y del helper en ambos RPC de Store. RLS y los triggers FIN01, Farmacia y ciclo de pedidos consultados siguen activos.
- Vercel POS `dpl_2Z8w8wgVpsWejiZs7ZYpsGUun6nm` y Store `dpl_8Nd1xDvXMvgVqrtEcF6Wc4BtFsZV` están `READY` en el merge SHA; sus alias productivos respondieron HTTP 200. Esto no verifica qué build instaló cada terminal.
- No se hicieron ventas, abonos, cancelaciones, ajustes de caja/inventario ni pedidos productivos de prueba. La QA manual de Muse no se inició. La matriz conserva los doce IDs y sus escenarios diferenciales.

## Gates definitivos del HEAD aprobado

Todos los checks obligatorios aprobaron el HEAD `44915ef84cd5c0c1cdc343e6aaa9c6b24ad43090`: Customer Messaging / finance boundary / lint / builds [46955603285](https://github.com/fdxruli/Lanzo-POS/actions/runs/46955603285), Financial Checkout Recovery Acceptance con browser offline, integración local y fixture PostgreSQL [46955603463](https://github.com/fdxruli/Lanzo-POS/actions/runs/46955603463), comparación global PR127 [46955603275](https://github.com/fdxruli/Lanzo-POS/actions/runs/46955603275), PWA Updater [46955603380](https://github.com/fdxruli/Lanzo-POS/actions/runs/46955603380), Vercel Preview Comments y Vercel POS Preview. No se repitieron workflows manuales ya aprobados sobre el mismo HEAD.

## Cambios aceptados y compatibilidad

- `financialIntentLedger.js`, `checkoutRollbackEvidence.js`, `checkoutAttemptRecovery.js`, `backupScope.js` y `usePosCheckout.js` amplían el contrato de rechazo autenticado al código y detalle exactos de motivo ausente. El rechazo sin detalle conserva la protección. El servidor anterior continúa siendo compatible y no emite el marcador nuevo.
- `OrderSummary.jsx` usa el payload financiero para la vista de una operación vinculada. La vista conserva el intento y la intención visibles y evita usar los importes del carrito cuando el detalle durable no está disponible.
- `loy-fix-prod-overlay.mjs` y el workflow canónico verificaron el conjunto exacto `20261202220000` en el merge SHA. El backend actual emite el marcador de rechazo; el frontend conserva la protección si una terminal se conecta a un backend anterior que no lo provee.

## Archivos de los grupos adicionales

- Pago mixto en `PaymentModal.jsx`, `PosModals.jsx`, `usePosCheckout.js` y `processSaleCore.js`. La pantalla requiere Farmacia Cloud con inventario y capacidad de cancelación. El procesador impide que la nueva modalidad derive hacia un escritor local.
- Disponibilidad y detalle de ventas en la migración candidata. Los cambios se protegen con huellas del catálogo de producción. La portada de Store conserva su configuración pública independiente en `EcommerceBusinessInformationPanel.jsx`.
- Estadísticas y detalle en `DashboardPage.jsx`, `CloudFinalStatsGrid.jsx` y `SalesHistory.jsx`. Costos, lotes y notificaciones en `ProductList.jsx`, `OrderSummary.jsx`, `Navbar.jsx` y `NotificationBell.jsx`.
- Regresión reproducible en `restaurant-real-financial-lab.mjs`, `loy-fix-prod-mapper.mjs` y `loy_fix_prod_checkout_writer_test.sql`, en Financial Checkout Recovery Acceptance.

## Presupuesto PWA

**PASS en el HEAD aprobado.** PWA Updater, lint/builds y Vercel POS Preview finalizaron con éxito; ver “Gates definitivos del HEAD aprobado”. La medida sintética anterior del artefacto fue 6,363,694 bytes de precache, 32 JavaScript y un máximo por recurso de 2,629,608 bytes.

Financial Checkout Recovery Acceptance aprobó PostgreSQL, integración y Chromium en el commit `84cebdd5`; el delta posterior recibió las validaciones focalizadas de la tabla anterior. La anotación histórica de dos errores lint reproducibles sobre BASE no describe el resultado del lint en el HEAD aprobado, que pasó. [Ejecución de GitHub Actions](https://github.com/fdxruli/Lanzo-POS/actions/runs/46934903024)

El formulario de pago mixto cubre tarjeta más transferencia y rechaza montos que exceden el total. D05 y cliente B conservan su estado histórico de evidencia no disponible.

PR127 detectó que la primera habilitación de pago mixto importaba el store desde PosModals y rompía la inicialización de la prueba del escáner. La decisión se movió a PosPageContent y se comprobó con 20 pruebas de escáner e integración POS. [Comparación que detectó la regresión](https://github.com/fdxruli/Lanzo-POS/actions/runs/46935197480)
