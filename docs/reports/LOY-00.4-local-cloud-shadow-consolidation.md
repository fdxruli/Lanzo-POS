# LOY-00.4 · Consolidación de Local, Cloud y Shadow

## Estado y revisión

- BASE de `main` verificado en GitHub y en el árbol de trabajo · `501bc20ff5c84a0003c22ebc7899846f5c13f8bc`. HEAD aprobado de PR #613 · `e43dab0fed9b4ff0d9ea2bd87895d214f5dc0a51`. Los PR #610–#613 están en el historial de BASE. El primer HEAD de implementación es `a8290e64ac38103e1ad44caa8932988e00fd8c3a`. El PR #614 enlaza el HEAD de revisión y sus gates. [PR #610](https://github.com/fdxruli/Lanzo-POS/pull/610) · [PR #611](https://github.com/fdxruli/Lanzo-POS/pull/611) · [PR #612](https://github.com/fdxruli/Lanzo-POS/pull/612) · [PR #613](https://github.com/fdxruli/Lanzo-POS/pull/613) · [PR #614](https://github.com/fdxruli/Lanzo-POS/pull/614)
- Vercel Production registró `READY` para POS y Store sobre BASE. La comprobación se hizo por proyecto, destino y SHA. La cobertura del build en terminales de checkout queda pendiente de evidencia local.
- Se usaron los informes LOY-00.1, 00.2 y 00.3, el runbook y la documentación del tenant. AUD-PROD-01 original no estaba disponible en el repositorio ni en los archivos adjuntos. Los identificadores COD se conservan según LOY-00.1. [LOY-00.1](LOY-00.1-transactional-foundation-hardening.md) · [LOY-00.2](LOY-00.2-customer-identity-recovery-hardening.md) · [LOY-00.3](LOY-00.3-commercial-financial-integrity.md)

## Causas y límites de autoridad

| Hallazgo | Corrección |
| --- | --- |
| COD-P1-001 · Shadow escribía las proyecciones por un RPC v1 que el trigger FIN01 bloquea bajo protocolo 2. | `pos_replicate_local_sale_v2` valida el contrato y decide admisión con la política del negocio bajo el lock FIN01. Abre el testigo privado solo durante una escritura de réplica; conserva el trigger y los permisos de los escritores financieros. El RPC histórico conserva la firma para negocios de protocolo 1. |
| COD-P1-002 · faltaba una compensación después del despacho y el ACK podía actualizar la proyección sin comprobar el claim vigente. | El commit Local ordinario ahora incluye mensaje y recibo. `cancelSaleCore` incorpora la compensación en su transacción Dexie después de verificar la dependencia Cloud. Ambos caminos de despacho aplican ACK bajo el token del claim en una sola transacción, junto con el estado y la caché. |
| Identidades y proyecciones | El UPSERT histórico podía modificar una fila de la misma licencia desde otra clave y sustituir partidas. Shadow ahora inserta una vez. Los ID de proyección de partidas y pagos nuevos incluyen la venta y la posición; el mensaje conserva la identidad Local. Un snapshot parcial o tardío protege la venta y el recibo Locales. Si Cloud devuelve el mismo ID de una venta Local histórica, esa proyección no reasigna su autoridad. |
| Decisión de checkout | Un error resolviendo un checkout Cloud elegible conserva el pedido. La selección Local/Free sin habilitación Cloud se resuelve antes de requerir identidad de transporte. Los estados finales del pedido se protegen contra una nueva confirmación. |
| Restauración de evidencia incompleta | La restauración bloquea archivos autenticados que declaran colas o estado financiero pendiente excluido del origen. Los estados resueltos antes de despacho dejan de contar como cola pendiente. |

| Modalidad / evento | Confirmación y efecto |
| --- | --- |
| Local / Free | Dexie confirma la venta, recibo, inventario y datos de caja o crédito bajo sus contratos vigentes. |
| Cloud ordinaria | PostgreSQL y FIN01 conservan los escritores de checkout, cancelación y recuperación. Un resultado indeterminado conserva la intención protegida. |
| Shadow venta | Dexie confirma la venta y el mensaje. PostgreSQL replica venta, partidas, pagos de lectura y eventos de auditoría/sync. El servidor vincula negocio, dispositivo, actor, ID de venta y recibo Local declarado por la terminal autenticada. |
| Shadow compensación | Dexie aplica las reglas existentes de reembolso, inventario, merma y crédito mediante `cancelSaleCore`. Cloud actualiza el estado de la réplica y conserva la evidencia del recibo compensatorio en la auditoría. Las tablas de efectos económicos y los totales propios de cancelación Cloud autoritativa siguen separados. |
| Shadow consulta | El evento `inspect` compara el mensaje durable con el hash de la venta original confirmada. Devuelve evidencia mínima de dependencia a un actor vigente con permiso `refunds`. |

La identidad de un recibo Local del nuevo contrato admite una terminal autorizada como fuente. El RPC comprueba la vinculación, la forma del evento y su integridad. La versión del evento permanece fija durante la vida de la operación. Para payloads nuevos se calcula SHA-256 sobre el JSONB canónico. Se verifica MD5 únicamente para los recibos v1 emitidos con ese contrato. El cierre FIN01 conserva soporte de recuperación de recibos del piloto detenido y bloquea nuevos eventos del piloto hasta que exista admisión vigente.

## Estados, orden y recuperación

| Estado original o compensatorio | Comportamiento |
| --- | --- |
| A/B · nunca despachada / pendiente sin claim | La misma transacción que cancela localmente sella el mensaje como `cancelled_before_dispatch`, con prueba positiva de origen y de ausencia de claim. |
| C/D · reclamada / enviada sin respuesta | El claim activo conserva la protección. Tras expirar se puede recuperar con la misma identidad, actor, dispositivo y mensaje. El reintento devuelve el recibo original si hubo commit. |
| E/F · ACK aplicado o perdido | Con ACK válido y consulta exacta del original, la cancelación puede registrarse por otro actor autorizado desde la terminal con el contexto Local aplicable. Ante ACK perdido primero se recupera el original. |
| G/H/I · conflicto, error terminal o histórico incompleto | Se retienen el diagnóstico y el mensaje original cuando existe. Los pendientes históricos sin evidencia se conservan para conciliación de solo lectura. |
| J · ya cancelada | `ALREADY_CANCELLED` conserva los datos originales. Una escritura tardía del original por la misma clave devuelve su recibo histórico. Una clave distinta choca con la identidad de la venta. |
| K/L/M · compensación pendiente, confirmada o sin respuesta | El outbox conserva el evento y la dependencia. Una entrega sin predecesor devuelve `SHADOW_DEPENDENCY_PENDING`. La aplicación serializa por venta y devuelve el mismo recibo en repetición. La expiración consume presupuesto de reintentos. Las incidencias terminales quedan en el outbox. El diagnóstico autorizado consulta por venta con `listOperationsForEntity` y conserva `status`, `attempts`, `lastError`, el recibo si existe y la referencia de dependencia. |

Los snapshots siguen los cursores y el alcance de `durableSnapshotService`. La caché conserva estado cancelado, partidas y pagos ante respuestas parciales. El ACK tarda lo que tarde el claim válido y el contexto original. Una generación posterior del mismo actor y dispositivo puede recuperar el mensaje después de volver a autenticarse. El cambio de configuración no modifica su autoridad, ni reserializa el histórico. Una venta Local que nunca tuvo marca de réplica sigue siendo Local. Las variantes especiales con evidencia incompleta continúan retenidas.

## Migraciones y reversión compatible

| Migración | Estado y dependencia |
| --- | --- |
| `20261129143225` · LOY-00.2 | **ACTIVATED.** Aplicada en el workflow canónico. El escritor de contado conserva firma, owner `postgres`, `search_path` y ACL de servicio. El rechazo por cliente no disponible ocurre antes del insert de venta; el replay idempotente conserva prioridad sobre la nueva validación. Builds históricos de terminales no acreditados quedan aceptados como riesgo operativo de QA, no como prueba de compatibilidad. |
| `20261201110000` · LOY-00.3 | **ACTIVATED.** Aplicada en el workflow canónico. El contrato del reporte preserva `line_total` y expone la asignación del descuento global. Owner `postgres`, `search_path` y ACL de servicio se conservaron. El fixture PostgreSQL 17 aprobado sigue siendo la evidencia de ejecución aislada. |
| `20261201145040` · Shadow | **ACTIVATED.** `pos_replicate_local_sale_v2` está disponible antes del despliegue del cliente v2; el RPC v1 mantiene su definición y permisos. La migración conservó owner, `search_path`, ACL, admisión FIN01 e idempotencia; no reescribió filas. RLS y triggers FIN01 siguen activos. |

La activación productiva de QA se ejecutó en orden por el workflow canónico. DRY_RUN `46761991422` confirmó el baseline fijado de 372 versiones, 14 remote-only exactas, overlay privado de 375 archivos y solo las tres LOY pendientes. APPLY `46762156628` aplicó esas tres versiones; la verificación posterior obtuvo cero pendientes y cero remote-only. La consulta del ledger confirmó 375 versiones, última `20261201145040`, y ninguna versión inesperada posterior al baseline. La inspección de contratos confirmó el rechazo LOY-00.2 antes del insert, asignación LOY-00.3, compatibilidad v1, endpoint v2, owner, ACL, `search_path`, RLS y triggers FIN01 activos. No se ejecutaron escrituras financieras de prueba ni se modificaron históricos.

La totalidad del uso actual es QA. El propietario acepta temporalmente que algunas terminales históricas no acrediten su build y puedan requerir actualización y recuperación asistida de pedidos. No se afirma que todas sean compatibles ni que se haya suspendido globalmente checkout o cancelaciones. Antes de comercialización se evaluará e implementará, si hace falta, negociación de capacidades o admisión de versiones que preserve recibos, operaciones pendientes y outbox. No extender esta aceptación a comercios reales. Ante una regresión de los contratos, usar una migración correctiva basada en las definiciones previas capturadas, conservando OID, grants, datos y ledger. No volver a un escritor que actualice ventas colisionadas.

## Validación técnica

| Matriz | Evidencia |
| --- | --- |
| SH-01 a SH-06 | PostgreSQL 17 aislado con trigger FIN01 real y permisos de dispositivo/sesión. Compatibilidad v1/v2, tenant y actor ajenos, contrato incorrecto, payload Cloud o inválido, conflicto de hash y recibo original tras repetir. |
| SH-07 a SH-11 | Dexie y transporte simulado para no despacho, commit Local, ACK, rollback, bloqueo si el original quedó indeterminado y reintento. PostgreSQL para compensación repetida, reembolso inválido, separación del actor de venta y cancelación. |
| SH-12 a SH-16 | PostgreSQL para dependencia ausente, venta tardía y concurrencia con conexiones independientes. Dexie para ACK con lease vencido, relevos de actor/dispositivo y retención legacy; la capacidad de enviar requiere un claim vigente. |
| SH-17 a SH-20 | Dexie para snapshot concurrente, proyección y compensación pendiente. PostgreSQL para piloto detenido, recibos, tenant y permisos. Worker de backup con AES-GCM y Dexie desechable para integridad, negocio, recibo portable y rechazo de importación con pendientes del origen o del destino. |
| SH-21 / SH-22 | PostgreSQL compara inventario, stock, caja, crédito y operaciones FIN01 antes y después de replica/compensación. La réplica terminal queda fuera de ventas cerradas. Gates vigentes cubren checkout, clientes, reportes, ActorRuntime, navegadores y builds aplicables. |

La prueba ejecutable `scripts/fin01/run-shadow-replication-tests.mjs --isolated-fixture` requiere un PostgreSQL 17 desechable de loopback en `127.0.0.1:55847` y una base vacía `fin01_cert_shadow`. Reutiliza el archivo de fixtures FIN01 y ejecuta la migración candidata completa, con datos sintéticos. Pasaron 577 pruebas focalizadas de JS en 39 archivos, incluidas las bases Dexie desechables para límite Local, outbox y respaldo. La regresión dirigida de colisión de autoridad pasó en una segunda ejecución con 52 pruebas. Los builds POS y Store y las 25 pruebas de arquitectura PWA también aprobaron. [Fixture FIN01](../../scripts/fin01/README.md) · [Contrato permanente](../loyalty/TRANSACTIONAL-CONTRACTS.md)

La compilación POS con configuración sintética equivalente al gate PWA precacheó **6,342,707 bytes, 43 recursos y 32 JavaScript**. El mayor recurso del precache ocupó 2,613,704 bytes. El límite total es 6,510,000 bytes y el individual, 3 MiB. El gate de navegador automatizado con Chromium reprodujo pérdida de respuesta, recarga offline, recuperación visual FIN01 y reenvío Shadow con el endpoint simulado. El fixture ahora requiere un mensaje íntegro desde el commit, incluso si se pierde la respuesta. PR127 halló 63 firmas compartidas en la primera comparación completa y cuatro fallos reproducibles del candidato. El ACK ahora acepta la normalización PostgreSQL del estado v1 histórico `completed` a `closed` sin reescribir el estado Local. Se actualizaron el recibo del fixture de snapshot y la lectura de Dexie del fixture de permisos, con las comprobaciones de orden y autorización vigentes. Pasaron 62 pruebas dirigidas. Los resultados remotos de la revisión vigente quedan vinculados al PR.

El respaldo portable cubre ventas, clientes, lotes, caja, inventario, apartados y cancelaciones Locales. La nueva venta Shadow conserva el ID del recibo en su fila exportable. La copia excluye sesiones autenticadas, intenciones financieras, logs, cola de reproducción, conflictos y cursores. La restauración completa sigue exigiendo negocio, integridad y revisión del destino. La recuperación del navegador original conserva la evidencia que un archivo incompleto dejó allí. Exportar e importar intenciones reproducibles con su autoridad original requeriría un contrato independiente.

## Matriz para aceptación final

| Área | Validación que corresponde a Codex y Muse |
| --- | --- |
| Checkout Cloud ordinario | Contado invitado y con cliente, pagos mixtos, intento incierto y compra propia de la terminal. Verificar rechazo LOY-00.2 después de activación. |
| Clientes y sincronización | Identidad canónica, archivo concurrente, reenvío del mensaje original, cambio de actor, colas tras reconexión y snapshots parciales. |
| Descuentos, partidas, inventario y lotes | Recibo persistido, cantidad, FEFO/lotes, costo conocido o incompleto y asignación del descuento global en reportes después de activar LOY-00.3. |
| Pagos y caja | Efectivo aplicado, cambio, tarjeta, transferencia, crédito, sesión y estación correctas; conciliación con reportes del mismo alcance. |
| Cancelaciones y Shadow | No despacho, venta replicada, reintento con pérdida de ACK en entorno aislado, otro actor con permiso, terminal equivocada, reportes y estado terminal. |
| Permisos y recuperación | ActorRuntime, RLS, licencia, cambio de sesión/dispositivo, bloqueos FIN01 y diagnóstico sin mutaciones para evidencia histórica. |
| PWA, escáner y tienda | Actualización conservando persistencia, arranque offline administrativo, Free/Local, Bot, escáner en dispositivo y Tienda aislada. |
| Restauración Local | Archivo sintético, negocio coincidente, recibo, origen con pendientes y destino protegido. |

D05 y cliente B quedan clasificados **HISTORICAL — EVIDENCE UNAVAILABLE**. Ambos incidentes permanecen individualmente sin resolver; se conservan los hallazgos y evidencias originales, sin recrear registros ni modificar operaciones históricas. Pueden reabrirse si aparece nueva evidencia. La limitación no bloqueó la activación QA. [Runbook](../runbooks/LOY-00.1-muse-terminal-recovery.md)

## Registro de activación

- PR auxiliar #615: merge `2f47a7db280c12bedbecddcfa6550f779d079fe0`. PR correctivo #616: merge `2e34e6db7ffabbcc372539ebbfed79178b486f87`. PR #614: HEAD aprobado `525ebdd48e102002f6f389efce675560752803e9`, merge `d835665917492380b7cc089078b6698f3d69305a`.
- Primer DRY_RUN fallido `46760353954` no aplicó DDL; evidenció el formato stdout/stderr corregido por #616. DRY_RUN final `46761991422` y APPLY `46762156628` pasaron.
- Ledger: 372 → 375. Únicas versiones añadidas: `20261129143225`, `20261201110000`, `20261201145040`. Última versión `20261201145040`; versiones eliminadas y adicionales: cero; pendientes: cero.
- Vercel Production para `d835665917492380b7cc089078b6698f3d69305a`: `lanzo-pos` deployment `dpl_BDwp5aFuCFvuKA5Wt1Ux6HawQB3X` READY, alias `lanzo-pos.vercel.app` HTTP 200; `lanzo-store` deployment `dpl_DqGDFThVqMvVZaWgGWiZ15uzxYyo` READY, alias `lanzo-store.vercel.app` HTTP 200.
- La auditoría final de Codex y Muse no se inició en esta intervención. LOY-01 no se inició.
