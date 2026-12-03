# LOY-FIX-PROD — remediación de la aceptación productiva

**Dictamen de revisión: BLOCKED.** El candidato está publicado como borrador en el PR #621. La aceptación técnica del HEAD y la autorización de liberación permanecen pendientes.

## Baseline verificado

- Repositorio fdxruli/Lanzo-POS. BASE y HEAD inicial: `45c047c5952d7c0787b77884f890495c44a85839`, merge del PR #618. El commit funcional `5a96aa15db523ac057ca5a91ac3a22bcedacf76b` forma parte de su historial.
- Vercel POS y Store, producción READY, publican el SHA de BASE.
- El ledger consultado en Supabase tiene 376 versiones y termina en `20261202120000`.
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

## Cambio preparado y resultados

`supabase/migrations/20261202220000_loy_fix_prod_checkout_discount.sql` ajusta el autorizador compartido, identifica el rechazo de motivo, protege la disponibilidad farmacéutica de Store y amplía el snapshot del historial. Conserva la normalización de motivos, los controles de permiso y la comparación posterior del descuento acumulado contra los importes autorizados. La huella de la definición efectiva protege contra drift.

- **PASS**. Con PGlite aislado, la rama SQL extraída de la definición efectiva reproduce `DISCOUNT_REASON_REQUIRED` con subtotal sintético $100, descuento individual $10 con motivo libre y descuento global nulo. Tras la migración, la misma rama calcula $90.
- **PASS**. Casos focalizados sin descuento, individual porcentual, global porcentual, combinación, fallback global legacy con motivo, motivo vacío, porcentaje inválido, permiso denegado y rechazo ante drift. La prueba ejecutó la normalización efectiva y la rama SQL de descuentos. El fixture PostgreSQL 17.6 con el mapper real reconcilió los escritores de contado con inventario y la cancelación mixta.
- **PASS**. El fixture del escritor FIN01 ejecutó los casos de línea, combinación, rechazo y pago mixto, con recibos y ausencia de segundos efectos. El recorrido FIN01 en Chromium también aprobó. La validación manual de Store y reportes en producción sigue pendiente.
- **PASS focalizado**. Se preparó el paquete privado `loy_fix_prod` con el hash del conjunto real de 376 versiones y el hash de la única migración candidata. Pasaron las 16 pruebas del overlay compartido. Con metadatos de las 376 versiones reales, la preparación y verificación local seleccionaron una sola migración candidata. También aprobó el parser con la salida CLI simulada. Tras la corrección focalizada de caducidad, el nuevo SHA-256 fijado en el overlay es `e90cdf61023c25aaf3a106620bfd17eb32536da772cfe22523e8c08bba33ef09`. El DRY_RUN canónico, APPLY y la verificación posterior permanecen **NOT RUN**.

- **PASS focalizado en PostgreSQL 17.6 aislado**. El archivo completo de migración modificado aplicó dentro de una sola transacción tras restaurar las definiciones productivas protegidas. La disponibilidad farmacéutica de Store exige `expiry_date` finita y vigente en UTC, igual que la autoridad efectiva de Farmacia; `alert_target_date` por sí sola no habilita la venta. Pasaron lotes con caducidad de hoy y futura (stock acumulado), vencidos, agotados y sin `expiry_date` con alerta futura; el producto no rastreado conserva el resultado sin contrato de stock farmacéutico. El historial devolvió partidas y pagos, retuvo nulos históricos y arreglos vacíos, y respetó filtros de producto/medio de pago y aislamiento entre licencias. La consulta de solo lectura no encontró publicaciones productivas afectadas.

La revisión y autorización del propietario preceden al merge y a cualquier activación. La secuencia de liberación pendiente incluye DRY_RUN sobre el ledger efectivo, APPLY exacto, controles de catálogo y permisos, y comprobación de los despliegues POS y Store. La matriz conserva los PASS anteriores ajenos al cambio. Muse no fue iniciado.

## Continuación del candidato

- `financialIntentLedger.js`, `checkoutRollbackEvidence.js`, `checkoutAttemptRecovery.js`, `backupScope.js` y `usePosCheckout.js` amplían el contrato de rechazo autenticado al código y detalle exactos de motivo ausente. El rechazo sin detalle conserva la protección. El servidor anterior continúa siendo compatible y no emite el marcador nuevo.
- `OrderSummary.jsx` usa el payload financiero para la vista de una operación vinculada. La vista conserva el intento y la intención visibles y evita usar los importes del carrito cuando el detalle durable no está disponible.
- `loy-fix-prod-overlay.mjs` y el workflow canónico preparan el conjunto exacto `20261202220000`. Una vez completada la aceptación y autorizada la liberación, el workflow exige SHA actual de main, DRY_RUN exacto y confirmación antes de APPLY. Hasta que se aplique SQL, el frontend conserva la protección para respuestas con el contrato anterior.

## Archivos de los grupos adicionales

- Pago mixto en `PaymentModal.jsx`, `PosModals.jsx`, `usePosCheckout.js` y `processSaleCore.js`. La pantalla requiere Farmacia Cloud con inventario y capacidad de cancelación. El procesador impide que la nueva modalidad derive hacia un escritor local.
- Disponibilidad y detalle de ventas en la migración candidata. Los cambios se protegen con huellas del catálogo de producción. La portada de Store conserva su configuración pública independiente en `EcommerceBusinessInformationPanel.jsx`.
- Estadísticas y detalle en `DashboardPage.jsx`, `CloudFinalStatsGrid.jsx` y `SalesHistory.jsx`. Costos, lotes y notificaciones en `ProductList.jsx`, `OrderSummary.jsx`, `Navbar.jsx` y `NotificationBell.jsx`.
- Regresión reproducible en `restaurant-real-financial-lab.mjs`, `loy-fix-prod-mapper.mjs` y `loy_fix_prod_checkout_writer_test.sql`, en Financial Checkout Recovery Acceptance.

## Presupuesto PWA

**PASS**. El build sintético equivalente a CI midió 6,363,694 bytes de precache, 32 JavaScript y un máximo por recurso de 2,629,608 bytes. Los builds de POS y Store y 23 pruebas de arquitectura PWA pasaron.

Financial Checkout Recovery Acceptance aprobó PostgreSQL, integración y Chromium en el commit `84cebdd5`. El delta posterior de costo y lint se validó con pruebas focalizadas y un nuevo build sintético. El lint puntual conserva dos errores reproducibles sobre BASE en ProductList y EcommerceBusinessInformationPanel. [Ejecución de GitHub Actions](https://github.com/fdxruli/Lanzo-POS/actions/runs/46934903024)

El formulario de pago mixto cubre tarjeta más transferencia y rechaza montos que exceden el total. D05 y cliente B conservan su estado histórico de evidencia no disponible.

PR127 detectó que la primera habilitación de pago mixto importaba el store desde PosModals y rompía la inicialización de la prueba del escáner. La decisión se movió a PosPageContent y se comprobó con 20 pruebas de escáner e integración POS. [Comparación que detectó la regresión](https://github.com/fdxruli/Lanzo-POS/actions/runs/46935197480)
