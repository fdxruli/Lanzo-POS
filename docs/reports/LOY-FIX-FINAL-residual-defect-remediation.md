# LOY-FIX-FINAL · Corrección de defectos transaccionales

**Dictamen. BLOCKED — LOY-FIX-FINAL.** Candidato parcial para revisión. La compensación Shadow de abonos posteriores acreditados requiere un contrato verificable en PostgreSQL y validación integrada. La protección incorporada rechaza, antes de confirmar la cancelación Local, las devoluciones Shadow que el contrato productivo rechazaría por importe o evidencia insuficiente.

## Base y producción

- BASE `beb08ab5b0f21aebc775f8cc241c9cd639d3e1eb`, merge del PR #617. POS y Store estaban en READY para ese mismo commit en Vercel.
- Supabase confirmó por lectura 375 versiones y última versión `20261201145040`. El RPC `public.pos_replicate_local_sale_v2(text,text,text,text,jsonb,jsonb)` estaba instalado con hash de definición `1eb3c4aa9a1b353da79517e1ea16769b`. El catálogo mostraba permisos de ejecución para `postgres`, `anon` y `authenticated`.
- El HEAD revisable y la lista completa de archivos son los del PR que contiene este informe. Las referencias de producto corresponden a BASE. Todos los cambios de la matriz están pendientes de activación. Muse queda reservado para después del cierre técnico y de la liberación autorizada.

## Matriz de aceptación

| Hallazgo | Causa y corrección | Evidencia y estado técnico | Migración | Muse pendiente |
| --- | --- | --- | --- | --- |
| FINAL-P1-001 | El escritor limitaba asignaciones inválidas y aun así restaba todo el abono. `customerCreditRepository.js` verifica dentro de Dexie cliente, autoridad de nota, duplicados, saldo y precisión. El ledger identifica el importe histórico sin nota. | Regresión Dexie de rechazo sin efectos y casos existentes de tarjeta y efectivo. Pendiente acreditar el contrato de deuda histórica, identidad de reintento y carrera con cancelación. Parcial. | — | Conciliar nota, cliente, ledger y caja. |
| FINAL-P1-002 | El RPC compara contra `saved.amount_paid`. `cancelSaleCore.js` comprueba el límite del recibo replicado antes de la cancelación Local. | Catálogo confirmado. Fixture PostgreSQL bloqueado en loopback al intentar conectar. La réplica aún carece de admisión de abonos posteriores con identidad y trazabilidad. Bloqueado. | Contrato nuevo pendiente. | Venta a crédito, abono, cancelación y convergencia. |
| FINAL-P1-003 | Se perdía el actor original entre el projector y el escritor. `salesCloudCashierService.js`, `salesCloudLocalRepository.js`, `bindActorTransaction.js` y `financialCancellationProjection.js` propagan autoridad y abortan la transacción al invalidarse. La ruta de cancelación usa el escritor compartido. | Dexie sintético con apertura tardía y cambio de actor en escritura. La omisión está demostrada. Pendiente composición integral con recibo durable y relevo. Parcial. | — | Relevo de actor con historial y recuperación. |
| FINAL-P2-001 | El borrador tenía precedencia sobre cliente y partidas del recibo. `salesCloudLocalRepository.js` proyecta campos presentes, conserva nulos explícitos y protege identidad y versión. | Prueba Dexie de índice del cliente, producto, lote y costo confirmados. Pendiente caracterizar todas las respuestas parciales y extensiones locales. Parcial. | — | Ver cliente, partidas, lotes y recibo histórico. |
| FINAL-P2-002 | El respaldo contaba abortos liberados como pendientes. `backupScope.js` exige pruebas de liberación y mantiene el bloqueo con estados ambiguos. | Exportación Dexie con intento liberado, aborto ambiguo y recibo pendiente. Pendiente prueba específica de restauración de ambos tipos de aborto. Parcial. | — | Respaldo y revisión de cobertura. |
| FINAL-P2-003 | El preview podía bloquear una intención propia que ya estaba despachada. `salesCloudCancellationService.js` busca la clave durable y ejecuta la recuperación antes del preview. | Pendiente prueba de reinicio con respuesta perdida, cambio de motivo y actor diferente. Parcial. | — | Abrir historial después de perder el ACK. |
| FINAL-P2-004 | Restauración y borrado dependían de una versión de marcador Local. `restoreDeletedSaleCore.js` y `salesService.js` reconocen evidencia terminal Cloud, Shadow y Local. | Suites de cancelación y restauración existentes. Pendiente verificación de cobertura y totales tras archivo, UI y borrado definitivo. Parcial. | — | Archivar, restaurar y conciliar totales. |
| FINAL-P2-005 | Parte de la disponibilidad comercial se comprobaba antes de la transacción. `db/sales.js` relee cliente, productos y lotes bajo la transacción. | Pendiente barreras de concurrencia, elegibilidad completa y verificación de todas las reservas. Parcial. | — | Cliente o lote archivado durante checkout y última unidad. |
| FINAL-P3-001 | Los informes históricos conservaban un estado anterior a la activación. Referencias fechadas en LOY-00.2 y LOY-00.3. | Verificación documental con el cierre canónico y el ledger efectivo. Corregido en el candidato. | — | — |

## Secuencia de activación

El candidato contiene cero migraciones nuevas. El conjunto liberable permanece indefinido hasta validar un contrato Shadow compatible, incluyendo la vinculación venta-cliente-abono-asignación, exclusividad de asignación, límite por evidencia, hash, orden causal y ausencia de efectos Cloud. Ampliar directamente el límite actual permitiría justificar devoluciones con montos cuya procedencia PostgreSQL carece de datos para comprobar.

Una vez acreditado el conjunto exacto de cambios, comparar el ledger efectivo y el catálogo con el overlay candidato. El paquete `loy_stabilization_614` documenta la liberación histórica y su conjunto ya está aplicado. La autorización de liberación deberá preceder al DRY_RUN exacto, la aplicación canónica de las versiones aprobadas, la verificación de ledger y permisos, el merge y la confirmación de POS y Store. El orden entre backend y frontend se determina con el contrato Shadow validado. [Procedimiento canónico](../SUPABASE_CANONICAL_PRODUCTION_MIGRATIONS.md)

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
