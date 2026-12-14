# ARCH-POS-CASH-01 — Aislamiento de POS, Checkout, Pedidos y Caja

**Dictamen técnico: PASS; PR preparado para auditoría.** El código se validó en `6ed83d5876ad7611ac2174a15fdf540ab89f6e9d`. Todos los workflows del PR en ese SHA finalizaron PASS, incluido el diferencial de suites completas: `NEW/CHANGED REGRESSIONS: 0`. Las suites globales conservan 30 fallos reproducidos también en BASE. El QA manual visual y funcional corresponde a Muse y queda pendiente; este informe no declara certificación manual.

## Identidad y alcance

- Repositorio: `fdxruli/Lanzo-POS`.
- Rama: `codex/arch-pos-cash-01`.
- BASE: `2bf4ce6452263406651cd91b161d626e0f5ed92d`.
- Árbol BASE: `7ea3092fe08e0c996e9f7c1b6ca65b89b158b30e` (coincide con el árbol Git local verificado).
- HEAD de código validado por CI: `6ed83d5876ad7611ac2174a15fdf540ab89f6e9d`.
- PR: [#676](https://github.com/fdxruli/Lanzo-POS/pull/676), abierto y listo para revisión; no fusionado.
- Deployment citado en la solicitud: `dpl_9VCJox52JcQpx78Ka4XiRGpuPmiP`. No se inspeccionó ni modificó.

Este cambio cubre la decisión financiera de ventas POS, checkout ecommerce y Caja. No cambia Productos, Inventario, reglas monetarias, RPC/RLS, modelos de restaurante ni contratos SQL. No hay migraciones. No se hicieron escrituras financieras, cambios de licencia ni despliegues en producción.

## Causa raíz confirmada

Antes de este cambio, `shouldUseCloudCashierSale` devolvía `useCloud: false` tanto para una venta Local autorizada como cuando Cloud era la autoridad pero faltaba un flag de implementación, el método de pago no era compatible o la capacidad de crédito no permitía esa ruta. `processSaleCore` ya detenía `decision_error`, pero las otras respuestas `false` podían continuar por la escritura Local. Por tanto, el resultado de una decisión de ejecución se estaba usando como evidencia de procedencia financiera.

En Caja, `getCashMode` reducía su decisión a `cloudEnabled`. Las rutas que interpretaban `!cloudEnabled` como Local no podían distinguir Cloud explícitamente desactivado de licencia, capacidad o contexto incompletos. Una capacidad ausente no probaba permiso para escribir en IndexedDB.

## Política implementada

`financialDataAuthority.js` devuelve una autoridad de datos separada de conectividad, modalidad comercial, actor y flags de despliegue. El scope queda vinculado a licencia, plan, capacidades, tenant y generación.

| Autoridad | Evidencia requerida | Lectura y escritura |
| --- | --- | --- |
| Local | Licencia efectiva y no bloqueada, aplicación y tenant listos, plan Free/Trial explícito, `cloud_sales_cashier`, `cloud_sales_credit` y `cloud_cash_sync` explícitamente desactivados. | Puede operar Local conforme a los guards existentes; la conectividad por sí sola no cambia la autoridad. `cloud_pos_sync` y `cloud_sales_sync_base` no conceden autoridad financiera y pueden seguir activos para Shadow autorizado. |
| Cloud | Licencia efectiva, aplicación y tenant listos, más la capacidad Cloud específica acreditada por el llamador. | Usa el escritor Cloud y conserva los guards de conexión, ActorRuntime, permiso, dispositivo, estación e idempotencia. Si la ruta Cloud no puede ejecutarse, se bloquea sin fallback Local. |
| No disponible | Licencia ausente, inválida, expirada o bloqueada; plan desconocido; capacidad faltante o ambigua; tenant no listo; o scope cambiado. | Caja permanece informativa/de solo lectura y los límites de escritura y checkout rechazan la operación. |

El actor no concede autoridad de datos. Los guards actuales siguen validando su identidad y permiso específico en el punto de escritura.

## Cambios y contratos preservados

- Checkout captura el snapshot de autoridad junto con el contexto del actor antes de la primera espera relevante. Revalida licencia, capacidades, tenant, dispositivo y actor antes de despachar Cloud, tras una respuesta remota y dentro de la transacción Local.
- Si el actor se revoca después de un commit Local, se permite únicamente reconciliar el recibo cuyo binding durable coincide en actor, sesión, dispositivo, tenant e intento; las operaciones nuevas siguen requiriendo autoridad vigente.
- Una decisión Cloud bloqueada o indeterminada no cae a Local. La metadata efímera del snapshot no se persiste como dato de venta.
- El checkout ecommerce mantiene la reserva del intento Cloud cuando no puede acreditar la autoridad; un recibo confirmado con proyección local pendiente continúa en recuperación y no inicia otro cobro.
- Caja captura autoridad y actor antes de resolver estación; compara scope y estación al volver de operaciones asíncronas. Las escrituras Local siguen revalidando actor, sesión, ownership y estación dentro de Dexie.
- La proyección que incluye sesión y movimiento Cloud valida identidad, estación y versión, respeta filas Local protegidas y aplica ambos registros en una sola transacción Dexie. La pérdida de autoridad durante la transacción revierte la proyección; no invalida un recibo Cloud confirmado.
- Se conserva la ruta Shadow existente. No se crea una modalidad híbrida nueva ni se reclasifica procedencia histórica.
- `ARCH-CAPABILITY-ISOLATION-01`, `ARCH-PRODUCT-DOMAIN-01`, `kitchenAccess.js`, `docs/loyalty/TRANSACTIONAL-CONTRACTS.md`, FIN01, HOLD, recuperación financiera y protección sanitaria siguen siendo los contratos de referencia. No se reabrieron esos trabajos.
- La transición post-downgrade, adopción histórica y alertas de antigüedad no se modificaron. La causa del antecedente CASH-AUTHORITY-REVIEW-01 sigue sin acreditarse; no se reconstruyó ni se alteró ninguna sesión.

## Archivos modificados

- `src/services/auth/financialDataAuthority.js` y su prueba.
- `src/services/cash/cashActor.js`, `cashFinancialGate.js`, `cashRepository.js`, `cashLocalRepository.js` y pruebas asociadas.
- `src/hooks/useCaja.js`, su prueba de recuperación y `src/pages/CajaPage.jsx`.
- `src/services/sales/processSaleCore.js`, `src/services/salesCloud/salesCloudCashierService.js` y pruebas de POS/checkout ecommerce.
- Fixtures de aceptación sintéticos de Local, Shadow y Cloud, y el probe ecommerce/PostgreSQL adaptado al callback real de checkout.
- Fixture de recuperación de crédito con estado de aplicación y plan Cloud explícitos; en handoff restaura la identidad antes de `appStatus: 'ready'` conforme al guard de Zustand.
- Probe de reembolso con diagnóstico de autoridad financiera para el rechazo de recuperación por actor distinto.
- Fixture `scripts/qa/single-instance-f012d2/actual-read.test.jsx` con licencia Free sintética y tenant activo concedido, para que el test de lectura Local ejercite autoridad Local acreditada.

Sin cambios a migraciones, `cashCloudRepository.js`, permisos SQL/RLS, `kitchenAccess.js`, conciliación post-downgrade, datos productivos, ni reglas de importes, impuestos o descuentos.

## Validaciones locales

| Comprobación | Resultado |
| --- | --- |
| ESLint de todos los archivos modificados | PASS; sin errores ni avisos. |
| ESLint del fixture de reembolso y del probe PostgreSQL actualizado | PASS; sin errores ni avisos. |
| ESLint y sintaxis del probe de recuperación de reembolso | PASS; sin errores ni avisos. |
| Fixture de proyección Local actualizado (`actual-read.test.jsx`) | PASS; ESLint y la prueba focal (1 test) pasan. |
| Autoridad financiera, Caja y checkout focalizados | PASS; 12 archivos, 207 pruebas. |
| Aceptación Local integrada del workflow | PASS; 46 archivos, 799 pruebas. |
| PWA update validation, selección de CI | PASS; 34 archivos, 402 pruebas. |
| Arquitectura PWA administrativa y recuperación de rutas | PASS; 2 archivos, 26 pruebas. |
| Build administrativo con variables sintéticas equivalentes a CI | PASS. |
| Postbuild: cierre de startup y assets del bot | PASS; 28 assets de startup y 27 dependencias estáticas del bot. |
| Build Store | PASS. |
| `git diff --check` | PASS. |
| Base de datos / migraciones / operaciones productivas | NOT RUN; no eran necesarias ni se realizaron. |
| Acceptance browser Playwright local | NOT RUN; el paquete Playwright no está instalado. El workflow PWA del PR instala su runner y ejecuta la aceptación. |
| QA visual y funcional de Muse | NOT RUN; escenarios al final de este informe. |

El build mostró avisos de importaciones dinámicas/estáticas y patrones Workbox sin coincidencia. No impidieron el build ni los audits postbuild; no se atribuyen a BASE sin una comparación de esos avisos en un build base equivalente.

## Regresión y rendimiento

El precache administrativo medido en BASE fue `6,608,320` bytes; el candidato produjo `6,623,591` bytes, un aumento de `15,271` bytes. Frente al límite fijo de `6,650,000`, quedan `26,409` bytes. El candidato contiene 30 JavaScript (límite 48); el mayor mide `2,824,245` bytes (menor que 3 MiB). Pasaron las pruebas de integridad offline, startup y Store libre de worker/manifest.

No se modificaron consultas, paginación, índices ni carga de historial. No se detectó una consulta duplicada o materialización atribuible a este cambio y no se inventan métricas de latencia, lecturas ni registros recorridos: rendimiento de consultas **NOT MEASURED**.

## CI contra BASE

Todos los workflows activados para `6ed83d5876ad7611ac2174a15fdf540ab89f6e9d` finalizaron PASS: Shared Terminal Actor Runtime Validation, PR127 Global Comparison, Financial Checkout Recovery Acceptance, Free Local Product Authority Validation, Customer Messaging Phase 4 Validation, PWA update validation y el estado Vercel del commit.

El diferencial de ActorRuntime ejecutó dos suites completas por lado. BASE: `10,660 passed / 30 failed / 52 skipped / 10,742 total` en ambas repeticiones. Candidato: `10,680 passed / 30 failed / 52 skipped / 10,762 total` en ambas. Los 30 fallos raw del candidato coinciden con los de BASE; el comparador reportó **0 regresiones nuevas o modificadas**. Los 20 tests adicionales del candidato pasaron.

La primera ejecución de ActorRuntime en el HEAD anterior identificó una prueba existente de proyección Local cuyo fixture no tenía licencia efectiva ni readiness de tenant. El resolver devolvía `unavailable` conforme a la política; se corrigió el fixture para conceder el tenant sintético y modelar una licencia Free efectiva. La prueba aislada y las dos suites completas del HEAD final pasan esa transición.

`PR127 Global Comparison` también terminó PASS en el HEAD final. No queda un check rojo sin clasificar en la ejecución del PR. El QA visual/funcional de Muse permanece NOT RUN conforme a la distribución de responsabilidades.

## CI, limitaciones y QA de Muse

El PR #676 está abierto y listo para auditoría; no se fusionó ni desplegó. Los fixtures y pruebas de CI son sintéticos. No se realizaron cambios de plan, ventas, cobros, movimientos, cierres, cancelaciones ni recuperaciones en producción.

Escenarios diferenciales mínimos para Muse, con fixtures de prueba, sin ventas ni cambios de plan productivos:

1. Nexo Free/Local: licencia y tenant válidos, capacidades Cloud explícitamente apagadas, venta/caja Local y modo offline; verificar que no se emitan intents de caja/venta Cloud indebidos. Comprobar el permiso de Admin moderno y la compatibilidad legacy permitida por su contrato.
2. Muse Pro/Cloud: capacidades vigentes, actor y estación autorizados; venta de contado, crédito habilitado y movimientos/cierre Cloud. Cortar conexión o cambiar actor/tenant/estación/capacidad durante preflight, RPC y respuesta; comprobar bloqueo sin fallback y conservación del recibo FIN01.
3. Autoridad indeterminada: licencia ausente, expirada, suspendida o bloqueada; plan/capacidad incompletos; flag de implementación apagado; método de pago no compatible; tenant no listo. Verificar lectura protegida y cero escrituras Local/Cloud.
4. Ecommerce reservado: perder autoridad antes de confirmar o recibir confirmación remota con proyección pendiente. Comprobar que reserva e intento permanezcan protegidos, sin otra venta/cobro ni liberación automática.
5. Históricos y restaurantes: caja Cloud tras downgrade, caja Local de otra estación, alertas de antigüedad, pedidos/mesas/cocina de procedencia Cloud o indeterminada, división de cuenta y HOLD. Comprobar consulta/recuperación según contrato, sin liquidar Cloud como Local ni atribuir procedencia nueva.
6. PWA offline y no regresión: navegación Local, actualización del worker, pedido/checkout protegido, farmacia, recetas, FEFO e inventario.

**Cierre:** PASS técnico y PR listo para auditoría. QA manual de Muse pendiente y no certificado. Sin cambios productivos, migraciones, merge ni deployment.
