# SALES-CANCELLATION-EVIDENCE-01 R2 · Matriz previa a implementación

Base de código auditada: `393e45c3f5f42fd1ea274a9af2ffb4a4780533d1`<br>
Base de integración requerida: `68c7314224d666e3b8ca389f85fb1235448cb3e2`<br>
Alcance: contratos de cancelación Free Local/Pro Cloud. S4.1/S4.2 y FIN01 permanecen fuera de alcance, salvo el harness de pruebas de #779.

## Invariantes

| ID | Invariante que debe conservarse |
|---|---|
| I01 Identidad | Una cancelación se vincula por una identidad durable de venta y cancelación. Alias simultáneos que discrepan, fuentes duplicadas o un mismo efecto consumido dos veces producen evidencia incompleta; no se elige una identidad arbitrariamente. |
| I02 Conservación financiera | Los reembolsos son subconjuntos de cobros originales identificados y no exceden lo cobrado en conjunto. Totales, asignaciones, pagos, reversas y montos por método deben conciliar sin compensaciones artificiales. |
| I03 Fechas | Cada venta, pago, reembolso y cancelación se atribuye a su propio timestamp durable. Un PAYMENT sin fecha no se descarta como si fuera cero; el indicador afectado queda incompleto si no se puede asignar a un período. |
| I04 Efectivo | Cada reembolso efectivo exige una sola salida de Caja compatible en identidad, venta, cancelación, monto, sentido, fuente, sesión y período. Falta, duplicado, ajeno o contradicción = incompleto. Tarjeta/transferencia no exigen salida de Caja. |
| I05 Crédito | Se aceptan los contratos de escritores Free y Cloud, pagos iniciales y posteriores asignados y reversiones legítimas. Un reembolso mayor al abono inicial puede ser válido si está cubierto por pagos posteriores conciliados. No se modifica el ledger histórico. |
| I06 Histórico | Se lee sin reparación la forma durable de cancelación anterior a R1 (v1 sin `refundId` ni `inventoryDispositionExecution`), la forma R1 y la forma R2. Evidencia derivada para comparar se marca como derivada; no se presenta como snapshot persistido. |
| I07 Inventario | Plan, venta original y ejecución son evidencias separadas. La restitución completa requiere partidas y cantidades originales conciliadas con eventos aplicados. Un plan, un ID no relacionado o un estado Cloud contradictorio no prueban devolución. |
| I08 Documento | Consulta de historial no equivale a permiso de exportación. Venta vigente, cancelación, reversiones financieras y restitución se describen separadamente. Estado autoritativo contradictorio impide un comprobante que afirme un hecho incompatible. |
| I09 Robustez | Datos nulos, tipo incorrecto, dinero/cantidad inválidos, fechas inválidas y aliases contradictorios retornan estado incompleto con razón específica; nunca lanzan desde Historial o Estadísticas. |
| I10 Autoridad y contexto | La fuente Free Local o Cloud autoritativa, negocio/tenant, actor, dispositivo, sesión y permisos se validan antes de exportar. Una consulta offline puede mostrar snapshot autorizado; no crea ni exporta una cancelación que la evidencia no autorice. |
| I11 Idempotencia | Cambio concurrente de venta/actor/negocio antes de exportar invalida la acción. Movimientos y efectos se identifican por referencias, no por igualdad accidental de monto/fecha. |

## Casos RED/GREEN requeridos

| Caso | Datos/recorrido real | Resultado exigido |
|---|---|---|
| R2-01 Escritores | Fixtures desechables ejecutan el escritor BASE, el escritor R1 y el escritor vigente R2; se vuelven a abrir Dexie y se leen por los entrypoints reales. | Cada versión se clasifica por el contrato que realmente persistió. BASE v1 sin ID de reembolso/objeto de ejecución no queda automáticamente invalidada si sus evidencias originales bastan. No se escriben cambios de backfill. |
| R2-02 Efectivo parcial | Venta $40, reembolso $10, movimiento `tipo=salida`, `source=sale_cancellation`, fecha/sesión/metadata enlazadas. | Cobrado neto $30, completo. Sin movimiento, movimiento repetido, no enlazado, salida de otro folio, monto/fecha/sesión contradictoria: Incompleto. |
| R2-03 Métodos | Cancelación con tarjeta o transferencia; variantes de solo efectivo y reembolso cero. | No se exige Caja para no efectivo. Reembolso cero no se infiere como faltante ni crea movimiento. Métodos y suma continúan conciliados. |
| R2-04 Crédito acumulado | Venta $40: cargo, pago inicial $10, pago posterior asignado $30, cancelación y reembolso por $40; recorrer también saldo pendiente y pago mixto. | Reembolso respaldado por ambas fuentes: Cobrado $0 completo. Reembolso que exceda los cobros identificados o use fuente dos veces: Incompleto. |
| R2-05 Períodos | Venta, abono inicial, pago posterior, devolución y cancelación en ventanas distintas; resolver desde cada período y desde rango total. | Cada indicador cambia en la fecha de su propio efecto. Una fila no localizada temporalmente nunca se convierte en $0 completo. |
| R2-06 Duplicación | Dos registros de la misma cancelación parcial/refundId y dos refunds con IDs distintos pero misma fuente financiera. | No duplica el monto. Evidencia de identidad duplicada/reutilización se informa incompleta; jamás devuelve $60 por un efecto único de $30. |
| R2-07 Efectivo Cloud | Ejecutar escritor Cloud/RPC y leer su ledger/movimiento real en PostgreSQL 17; probar movimiento correcto, ausente, ajeno, repetido y contradictorio. | Una salida exacta respalda un reembolso efectivo; los otros casos son incompletos. Sin exigir movimiento para tarjeta. Tenant/permiso no se debilitan. |
| R2-08 Historial Nexo | Fixture de solo lectura con la forma durable Free de Farmacia Nexo: v1 sin `refundId` ni `inventoryDispositionExecution`, con aliases, refunds, fuentes, estado y eventos de inventario realmente almacenados. | Lectura fiel, sin datos inventados, sin mutar el fixture y sin degradar evidencia coherente a desconocida por ausencia de campos posteriores. Valores contradictorios siguen incompletos. |
| R2-09 Comprobante Cloud | Venta cancelada con `inventoryReversalStatus=applied`, pendiente, `not_required`, contradictorio y sin snapshot; mezclar estado Cloud, descripción de plan y evento de ejecución. | `applied` autoritativo nunca se rotula “Stock no devuelto”. El comprobante distingue ejecución acreditada, plan y detalle desconocido. Contradicción que invalida la afirmación bloquea exportación. |
| R2-10 Restitución | Lotes/variantes, devolución completa, parcial, merma, sin retorno, plan sin ejecutar, evento faltante o de otra venta/cancelación. | Solo la ejecución durable conciliada acredita unidades restituidas. Se conservan conteos por línea/unidad y razones específicas. |
| R2-11 Valores adversariales | Cantidades/montos `null`, objetos, NaN, infinito, negativos, decimales inválidos, string malformado, fecha inválida, IDs vacíos/duplicados y aliases en desacuerdo. | Ningún consumidor lanza; evidencia afectada queda incompleta con código/razón comprobable. No se clampa ni convierte a cero para simular completitud. |
| R2-12 Documento/UI | Desde Historial montado: venta vigente, cancelada compatible BASE/R1/R2, snapshot offline, reversión concurrente y cambios de actor/negocio/dispositivo/permisos. | Consultar permitido según identidad. Solo exportar cuando autorización, contexto y evidencia habilitan el documento y su estado. Antes de imprimir/descargar se revalida identidad y estado. |
| R2-13 Estadísticas/UI | Escritores reales Dexie y Cloud; indicadores de venta/cobro/crédito por período, después de recarga/reapertura. | Efectos íntegros producen totales completos; evidencia parcial/contradictoria afecta solo métricas dependientes y no rompe pantalla. |
| R2-14 PWA | Precache construido con perfil idéntico y comparado con BASE/main integrado, por lista lógica y bytes. | No sube el límite. Optimización solo mediante reducción segura y probada; conservar margen no negativo y tamaños por recurso válidos. |

## Jornada integral

Se conserva el escenario acreditado en #782: producto $40; lotes A 5×$20 y B 3×$30; Caja +$50 y −$10; efectivo 2×B por $80, recibido $100/cambio $20; crédito 1×B por $40, abono $10 y liquidación $30; tarjeta 1×A por $40; cancelación y restitución de esa tarjeta; corte esperado $160.

Aceptación final, en Free Local y Pro Cloud: ventas vigentes $120, cobrado $120, crédito originado $30, deuda $0, COGS $90, utilidad $30, A 5/B 0, efectivo neto $160, comprobante cancelado correcto y bitácora coherente. No cerrar turnos de QA ni modificar datos productivos; usar fixtures desechables con writers, pantallas montadas, recarga y reapertura.

## Checkpoint de implementación

Estado tras el primer GREEN focal (aún no es aceptación integral):

- RED conservada en commit `4773881b238b192b3e3a4bab6977ff437024c39a`: 8 fallos de evidencia observados antes de implementar (reembolso de Caja excluido, PAYMENT sin timestamp omitido, refund superior al pago inicial rechazado, cancelación duplicada sumada, snapshot pre-R1 rechazado, restitución legacy ignorada, cantidades `Symbol` lanzando y estado Cloud `applied` representado como no devuelto).
- GREEN focal actual: seis suites, 145 pruebas; incluyen escritor real de cancelación y cobro de cliente en Dexie, reconstrucción tras lectura, servicio y `HistoricalSaleReceiptDialog` montado, flujo completo de abono inicial + pago posterior + devolución, y mapper Cloud.
- Los eventos de inventario previos a R1 solo acreditan devolución legacy completa cuando venta, plan, IDs, timestamp, producto, total y lotes señalados concuerdan. Si el evento agrupó varios lotes y no guardó cantidad por lote, la restitución permanece desconocida.
- El build de producción integrado de `main` pasó (44 entradas precacheadas, 6,708,600 B); el build candidato también termina, pero queda en 6,730,792 B, 5,792 B por encima del límite fijo de 6,725,000 B. El inventario exacto está en `docs/qa/evidence/sales-cancellation-evidence-r2/precache.json`. No se amplió el límite.
- Chromium real instaló el Service Worker y montó el shell sin errores al recargar con el servidor detenido; el resultado está en `docs/qa/evidence/sales-cancellation-evidence-r2/offline-shell-smoke.json`. Este smoke no autentica ni consulta una venta Dexie.
- La suite amplia de 66 archivos reportó 843/850 pruebas. Sus siete fallos se repitieron sin cambio en `main`: una expectativa FEFO de variantes comerciales y seis expectativas de mock en WhatsApp. No se atribuyen a este delta.
- La primera ejecución CI del PR falló el chequeo de espacio en blanco de este documento (corregido localmente) y la barrera oficial de precache por el mismo exceso de 5,792 B. El build/postbuild no fallan por compilación. Quedan pendientes CI posterior a la corrección del documento y resolver el margen PWA.
- Pendiente esencial: PostgreSQL 17/RPC Cloud con fixture desechable, jornada completa Free/Pro con Chromium y Dexie, recarga/reapertura de esa jornada y aceptación de los escritores Cloud efectivos. Hay PostgreSQL 17.12 local aislado, pero no un backend Supabase desechable/RPC de la aplicación; no se llamó a proyectos Cloud existentes. La forma Nexo se prueba con un fixture derivado del escritor histórico; el registro QA original no está disponible en el workspace.
