# ARCH-POS-CASH-01 — Aislamiento de POS, Checkout, Pedidos y Caja

**Dictamen provisional: PASS local; CI pendiente de repetir.** El código financiero validado localmente está en `8833f3e5710c8e3dd0ed9a7434e49e2f13ceafc8`; el probe PostgreSQL y el fixture Cloud se corrigieron en revisiones posteriores. La ejecución más reciente recuperó el recibo tras recargar, pero el guard de Zustand rechazó un parche atómico que mezclaba identidad y `appStatus: 'ready'` durante el handoff. El fixture ahora restaura la identidad primero y la disponibilidad de la app después, respetando ese guard. La nueva matriz CI aún debe validar la transición. El QA manual de Muse queda pendiente. Este informe no declara certificación manual.

## Identidad y alcance

- Repositorio: `fdxruli/Lanzo-POS`.
- Rama: `codex/arch-pos-cash-01`.
- BASE: `2bf4ce6452263406651cd91b161d626e0f5ed92d`.
- Árbol BASE: `7ea3092fe08e0c996e9f7c1b6ca65b89b158b30e` (coincide con el árbol Git local verificado).
- HEAD de implementación sometido a las validaciones locales: `8833f3e5710c8e3dd0ed9a7434e49e2f13ceafc8`.
- HEAD del PR anterior a la corrección del fixture: `39fac3c4e747d6d8406167a43d99b754b5808d38`.
- PR: [#676](https://github.com/fdxruli/Lanzo-POS/pull/676), abierto como Draft; no fusionado.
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

Sin cambios a migraciones, `cashCloudRepository.js`, permisos SQL/RLS, `kitchenAccess.js`, conciliación post-downgrade, datos productivos, ni reglas de importes, impuestos o descuentos.

## Validaciones locales

| Comprobación | Resultado |
| --- | --- |
| ESLint de todos los archivos modificados | PASS; sin errores ni avisos. |
| ESLint del fixture de reembolso y del probe PostgreSQL actualizado | PASS; sin errores ni avisos. |
| ESLint y sintaxis del probe de recuperación de reembolso | PASS; sin errores ni avisos. |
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

La comparación de pruebas/CI contra BASE queda a cargo de los workflows de #676. Las pruebas focales y los builds locales pasan; eso no sustituye la comparación global ni la aceptación browser.

## CI, limitaciones y QA de Muse

Al actualizar este informe, #676 seguía como Draft. La ejecución sobre `39fac3c4e747d6d8406167a43d99b754b5808d38` pasó browser offline, integración Local, PWA, Customer Messaging, autoridad Free Local y pruebas focalizadas de ActorRuntime. El checkout Cloud PostgreSQL del probe también pasó. La siguiente ejecución mostró primero que el fixture omitía `appStatus: 'ready'`, lo que bloqueaba la consulta de recibo al recargar; tras corregirlo, esa recuperación pasó. En el handoff posterior, el diagnóstico confirmó `appStatus: admin_login_required` porque `tenantSafeState` rechazó el parche atómico de identidad y disponibilidad; la revisión actual separa ambas actualizaciones y conserva evidencia de autoridad en caso de un fallo posterior. La matriz completa debe pasar para el HEAD final antes de marcar listo para revisión.

Escenarios diferenciales mínimos para Muse, con fixtures de prueba, sin ventas ni cambios de plan productivos:

1. Nexo Free/Local: licencia y tenant válidos, capacidades Cloud explícitamente apagadas, venta/caja Local y modo offline; verificar que no se emitan intents de caja/venta Cloud indebidos. Comprobar el permiso de Admin moderno y la compatibilidad legacy permitida por su contrato.
2. Muse Pro/Cloud: capacidades vigentes, actor y estación autorizados; venta de contado, crédito habilitado y movimientos/cierre Cloud. Cortar conexión o cambiar actor/tenant/estación/capacidad durante preflight, RPC y respuesta; comprobar bloqueo sin fallback y conservación del recibo FIN01.
3. Autoridad indeterminada: licencia ausente, expirada, suspendida o bloqueada; plan/capacidad incompletos; flag de implementación apagado; método de pago no compatible; tenant no listo. Verificar lectura protegida y cero escrituras Local/Cloud.
4. Ecommerce reservado: perder autoridad antes de confirmar o recibir confirmación remota con proyección pendiente. Comprobar que reserva e intento permanezcan protegidos, sin otra venta/cobro ni liberación automática.
5. Históricos y restaurantes: caja Cloud tras downgrade, caja Local de otra estación, alertas de antigüedad, pedidos/mesas/cocina de procedencia Cloud o indeterminada, división de cuenta y HOLD. Comprobar consulta/recuperación según contrato, sin liquidar Cloud como Local ni atribuir procedencia nueva.
6. PWA offline y no regresión: navegación Local, actualización del worker, pedido/checkout protegido, farmacia, recetas, FEFO e inventario.

**Cierre:** implementación y comprobaciones locales PASS; dictamen global PARTIAL hasta CI completo en el HEAD final del PR y QA manual de Muse. Sin cambios productivos, migraciones, merge ni deployment.
