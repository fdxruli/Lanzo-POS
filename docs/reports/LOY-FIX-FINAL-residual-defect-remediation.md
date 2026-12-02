# LOY-FIX-FINAL · Corrección de defectos transaccionales

**Estado.** El PR #618 implementa la compensación de cobranzas posteriores con evidencia durable. Sigue en borrador hasta acreditar las garantías de integración restantes y registrar el resultado del HEAD revisado. La activación productiva requiere autorización posterior.

## Base y producción

- BASE `beb08ab5b0f21aebc775f8cc241c9cd639d3e1eb`, merge del PR #617. POS y Store estaban en READY para ese mismo commit en Vercel.
- Supabase confirmó por lectura 375 versiones y última versión `20261201145040`. El SHA-256 del listado ordenado de versiones es `b62b3aa424c76abc7d79792f0f46aa6e303b9ee73c475c3f5218b6b983e08ac2`. Se corroboraron las 14 versiones de octubre que existen solo en el remoto. El RPC `public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb)` estaba instalado con hash de definición `1eb3c4aa9a1b353da79517e1ea16769b`. El MD5 de `prosrc` es `1d4583170ca9d34452465f5cff8c9278`. Ambos hashes se calcularon sobre la misma fila del catálogo y representan textos distintos. La migración protege la definición completa con `pg_get_functiondef`. El catálogo mostraba permisos de ejecución para `postgres`, `anon` y `authenticated`.
- El HEAD revisable y la lista completa de archivos son los del PR que contiene este informe. Las referencias de producto corresponden a BASE. Todos los cambios de la matriz están pendientes de activación. Muse queda reservado para después del cierre técnico y de la liberación autorizada.

## Matriz de aceptación

| Hallazgo | Causa y corrección | Evidencia y estado técnico | Migración | Muse pendiente |
| --- | --- | --- | --- | --- |
| FINAL-P1-001 | El escritor limitaba asignaciones inválidas y aun así restaba todo el abono. `customerCreditRepository.js` verifica dentro de Dexie cliente, autoridad de nota, duplicados, saldo y precisión. El ledger exige un saldo inicial Local con referencia de migración para el importe histórico sin nota y guarda la identidad de una solicitud explícita de pago. | Regresión Dexie de rechazo sin efectos y casos existentes de tarjeta y efectivo. Pruebas de deuda histórica, repetición con misma identidad y composición abono/cancelación Shadow. Pendiente prueba de una carrera entre abono y cancelación, y recuperación del contexto de confirmación tras recargar la UI. Parcial. | — | Conciliar nota, cliente, ledger y caja. |
| FINAL-P1-002 | El RPC comparaba contra `saved.amount_paid`. La cancelación v3 captura asignaciones verificadas de Dexie en el evento durable. El RPC conserva v2 y registra evidencia v3 con exclusión por tenant, abono y venta, y límites por método. | Dexie validó abono, protección pre-commit, cancelación y reintento. El fixture PostgreSQL 17 cubre causalidad, replay, límites, abono distribuido, liquidación y comparación de tablas económicas. El primer intento detectó una consulta agrupada inválida. El fixture corregido pasó los ocho grupos (incluido SH-22) en PostgreSQL 17.6 aislado, con igualdad de las tablas económicas antes y después. | `20261202120000` | Venta a crédito, abono, cancelación y convergencia. |
| FINAL-P1-003 | Se perdía el actor original entre el projector y el escritor. `salesCloudCashierService.js`, `salesCloudLocalRepository.js`, `bindActorTransaction.js` y `financialCancellationProjection.js` propagan autoridad y abortan la transacción al invalidarse. La ruta de cancelación usa el escritor compartido. | Dexie sintético con apertura tardía y cambio de actor en escritura. La omisión está demostrada. Pendiente composición integral con recibo durable y relevo. Parcial. | — | Relevo de actor con historial y recuperación. |
| FINAL-P2-001 | El borrador tenía precedencia sobre cliente y partidas del recibo. `salesCloudLocalRepository.js` proyecta campos presentes, conserva nulos explícitos y protege identidad y versión. | Prueba Dexie de índice del cliente, producto, lote y costo confirmados. Se probó preservar partidas de una revisión confirmada ante un fragmento y diferir cuando solo hay un borrador. La compatibilidad de respuestas legacy que omiten toda la colección mantiene pendiente su caracterización. Parcial. | — | Ver cliente, partidas, lotes y recibo histórico. |
| FINAL-P2-002 | El respaldo contaba abortos liberados como pendientes. `backupScope.js` exige pruebas de liberación y mantiene el bloqueo con estados ambiguos. | Exportación Dexie con intento liberado, aborto ambiguo y recibo pendiente. El destino conserva ambos tipos de aborto liberado y bloquea intentos ambiguos, pendientes, con fallo de proyección o en conflicto. | — | Respaldo y revisión de cobertura. |
| FINAL-P2-003 | El preview podía bloquear una intención propia que ya estaba despachada. `salesCloudCancellationService.js` busca la clave durable y ejecuta la recuperación antes del preview. | Fixture Dexie reabre la base tras el despacho con recibo pendiente, conserva el motivo original, rechaza adopción por otro actor y aplica el recibo sin preview o segundo despacho. El historial permite consultar la cancelación confirmada y busca su recibo antes de abrir el flujo de una cancelación nueva. | — | Abrir historial después de perder el ACK. |
| FINAL-P2-004 | Restauración y borrado dependían de una versión de marcador Local. `restoreDeletedSaleCore.js` y `salesService.js` reconocen evidencia terminal Cloud, Shadow y Local. | Pruebas de restauración documental de Cloud, Shadow y marcador Local incompleto. La interfaz y el vaciado conservan ventas protegidas. Pendiente composición de cobertura y totales tras archivo. Parcial. | — | Archivar, restaurar y conciliar totales. |
| FINAL-P2-005 | Parte de la disponibilidad comercial se comprobaba antes de la transacción. `db/sales.js` relee cliente, productos y lotes bajo la transacción. | Dexie verifica cliente archivado, producto y lote desactivados, lote ajeno y dos commits concurrentes sobre la última unidad. Pendiente cubrir todas las combinaciones de reservas y elegibilidad temporal. Parcial. | — | Cliente o lote archivado durante checkout y última unidad. |
| FINAL-P3-001 | Los informes históricos conservaban un estado anterior a la activación. Referencias fechadas en LOY-00.2 y LOY-00.3. | Verificación documental con el cierre canónico y el ledger efectivo. Corregido en el candidato. | — | — |

## Contrato Shadow y activación

El RPC de réplica conserva los eventos v2 y anuncia `collection_evidence_version: 1` al inspeccionar una dependencia válida. La terminal requiere este anuncio para emitir una cancelación v3 con cobranzas posteriores. La transacción Dexie contrasta asignaciones de la nota con su asiento PAYMENT, cliente, medio, importe total y referencias de caja cuando existen. El backend valida el recibo original y sus pagos por medio, valida la evidencia declarada por la autoridad Local, y controla que ningún abono respalde asignaciones incompatibles. Solo se escribe un registro privado de evidencia y el estado replicado. La evidencia certifica coherencia dentro del modelo de autoridad Local.

Tras la aprobación técnica y autorización, fusionar #618. El frontend conserva la protección previa mientras la RPC instalada omita la capacidad nueva. En el workflow canónico y sobre el SHA exacto de `main`, ejecutar `DRY_RUN` con paquete `loy_final_shadow` y `expected_versions=20261202120000`. El overlay exige las 375 versiones conocidas, su SHA-256, las exclusiones históricas y el hash de la migración candidata. Si el resultado enumera solo esa versión y la revisión autoriza aplicar, ejecutar `APPLY` con confirmación `APPLY 20261202120000`. Verificar 376 versiones, última `20261202120000`, catálogo y grants del RPC, RLS y ACL de la tabla privada, y los despliegues POS y Store del SHA esperado. El workflow conserva los guards y el paquete histórico de #614. [Procedimiento canónico](../SUPABASE_CANONICAL_PRODUCTION_MIGRATIONS.md)

## Validaciones ejecutadas

| Validación | Resultado |
| --- | --- |
| Suites focalizadas de respaldo, crédito, Cloud, FIN01 y ventas | **PASS** · 701 pruebas en 52 archivos |
| ESLint de archivos JavaScript modificados | **PASS** · 0 errores y 3 advertencias preexistentes por `console` |
| Builds locales POS con configuración sintética del gate y Store | **PASS** |
| Arquitectura PWA sobre los artefactos generados | **PASS** · 23 pruebas. Precache sintético de 6,345,282 bytes y 32 archivos JS. Mayor archivo de 2,613,916 bytes. Límites respectivos de 6,510,000 bytes, 48 JS y 3 MiB. |
| Pruebas de recibos WhatsApp y comercio electrónico | **FAIL** · 6 fallos reproducidos en el candidato y en BASE |
| Fixture PostgreSQL Shadow local | **BLOCKED** · conexión rechazada a `127.0.0.1:55847`. Validación de un contrato nuevo **NOT RUN**. |
| Workflows de GitHub y preview Vercel | En ejecución al publicar el borrador. [PR #618](https://github.com/fdxruli/Lanzo-POS/pull/618) |
| QA manual Muse y prueba de actualización en navegador local | **NOT RUN** |

Código y artefactos verificados en `9a174b88c1b96d2832573f492ddd9d1cd35d3909`. El commit posterior solo registra esta evidencia.


### Continuación de #618

- El diff contra BASE quedó limpio con `git diff --check`. Los controles Free Local Product Authority, Dexie Recovery y Customer Messaging aprobaron el primer commit Shadow después de ese ajuste.
- El log del primer fixture ampliado mostró SQLSTATE 42803 aunque el job aparecía verde por la tubería a `tee`. El candidato corrige la agregación y agrega `pipefail` al paso para hacer obligatorio el éxito real. [Log inicial](https://github.com/fdxruli/Lanzo-POS/actions/runs/46775424348/job/143099494912)
- El overlay conserva las comprobaciones de integridad y ejecuta el parser de DRY_RUN para ambos modos. Pasaron las 25 pruebas de overlay y guard canónico.
- La migración se preparó para revisión. El DRY_RUN productivo, APPLY, merge y QA de Muse quedan pendientes de sus condiciones de autorización.
- La suite focalizada de la segunda revisión aprobó 396 pruebas en 26 archivos, incluidas proyecciones parciales y restauración protegida.
- Compilaciones finales de POS y Store y 25 pruebas de arquitectura PWA aprobaron. Precache sintético de 6,350,749 bytes en 43 recursos, 32 JavaScript y archivo máximo de 2,617,563 bytes. Validación focalizada posterior de 290 pruebas en 19 archivos y 8 pruebas de autoridad Local.
- El fixture de réplica, ejecutado en un PostgreSQL 17.6 desechable de loopback, finalizó con código 0. El servicio se eliminó al terminar. Se compararon los seis nombres y mensajes de error de WhatsApp en BASE y el candidato. Coinciden.

### Gates diferenciales

- En `19a1c51c` GitHub Actions aprobó el fixture PostgreSQL, integración local, navegador offline, PWA, calidad focalizada y preview POS. El fixture reportó éxito en el paso Shadow con `pipefail`. [Financial Checkout Recovery Acceptance](https://github.com/fdxruli/Lanzo-POS/actions/runs/46777382468)
- PR127 identificó 16 firmas candidatas en cuatro archivos y bloqueó las repeticiones porque su límite es 10. Se corrigieron los fixtures para representar el índice `cloudSaleId` del esquema real, la identidad Cloud de la cancelación y un cliente vigente en la prueba de caja. La prueba de publicación comprueba autoridad y secuencia sin fijar un número de comprobaciones internas. [Comparación PR127](https://github.com/fdxruli/Lanzo-POS/actions/runs/46777382495)
- Los gates Shared Terminal también señalaron intermitencias de navegación del catálogo. Se reprodujo en local el timeout después de pulsar el enlace. Las pruebas esperan los eventos y el vaciado de React con `act`, conservan las aserciones de navegación y del borrador y mantienen los mismos timeouts y comparadores. Aprobaron 90 pruebas focalizadas en los cinco archivos afectados. Los gates deben volver a acreditar el HEAD publicado. [Actor Runtime](https://github.com/fdxruli/Lanzo-POS/actions/runs/46777382419) · [Actor Scoped Storage](https://github.com/fdxruli/Lanzo-POS/actions/runs/46777382503)
