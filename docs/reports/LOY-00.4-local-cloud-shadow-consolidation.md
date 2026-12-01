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
| `20261129143225` · LOY-00.2 | **ACTIVATION PENDING.** Ausente del ledger. El escritor de contado coincide con la huella protegida, firma, owner `postgres` y ACL de servicio. Falta cotejar, en todas las terminales con checkout Cloud habilitado, el build efectivo y su capacidad de persistir el rechazo exacto y verificar el intento. Preservar intención, recibo y pedido pendientes antes de actualizar. |
| `20261201110000` · LOY-00.3 | **ACTIVATION PENDING.** Ausente del ledger. La función interna de reporte coincide con su huella de preactivación, owner `postgres` y ACL de servicio. La validación PostgreSQL 17 de LOY-00.3 se reutiliza. El ledger llega a `20261127054627`. Las dos versiones pendientes pueden avanzar por la secuencia normal después de acreditar LOY-00.2. No se estableció una secuencia soportada fuera de orden. |
| `20261201145040` · Shadow | Candidata. Requiere gates de la revisión exacta, activación de los predecesores y verificación de catálogo. La ruta SQL conserva la compatibilidad del frontend v1 durante el despliegue. Conserva firma/grants del RPC v1 y agrega un único endpoint con los roles de transporte POS y validación interna de actor/tenant. Compara huellas del wrapper, escritor, admisión FIN01, trigger y helper de idempotencia. La instalación usa un `lock_timeout` de 5 segundos y no reescribe filas. En operación, la consulta/compensación mantiene locks por venta y la política FIN01 usa el lock compartido por negocio. |

La migración Shadow se aplicó únicamente en PostgreSQL 17 aislado. En producción se hicieron lecturas del ledger y catálogo. Las tablas inspeccionadas de ventas, partidas, pagos, auditoría, idempotencia y admisión conservan RLS y carecen de grants de escritura para los roles de cliente. Para activar por orden, preservar evidencia Local, comprobar el build de cada terminal habilitada, ejecutar LOY-00.2 y verificar huella/ACL/ledger, aplicar LOY-00.3 y confirmar el contrato de reporte. Después de aprobar el candidato exacto, coordinar la instalación SQL Shadow antes de que las terminales reciban el frontend que emite eventos v2. Así las terminales v1 conservan su ruta y los mensajes v2 disponen del endpoint desde su primer despacho. Si el orden no se puede asegurar, posponer el despliegue del cliente. Mantener la política FIN01 de cada licencia. Ante una regresión de LOY-00.2 o LOY-00.3, usar una migración correctiva basada en las definiciones previas capturadas, conservando OID, grants, datos y ledger. Para Shadow, detener nuevos despachos bajo los mecanismos de admisión existentes y conservar la ruta de recibos y el estado terminal. Revertir a un escritor que vuelve a actualizar ventas colisionadas reabriría el defecto. Una corrección SQL debe mantener la guarda de inserción única y conservar todos los recibos.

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

D05 y cliente B continúan **PENDING LOCAL EVIDENCE**. Conservar el pedido, la intención, el directorio y el outbox de la terminal original antes de actualizar; inspeccionar solo lo necesario. El resultado de esos incidentes es independiente de la activación coordinada y de la aceptación técnica de los contratos nuevos. [Runbook](../runbooks/LOY-00.1-muse-terminal-recovery.md)
