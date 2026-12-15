# ARCH-POS-CASH-01 — Aislamiento de POS, Checkout, Pedidos y Caja

## Cierre de regresiones e integración definitiva #676

### Referencias y alcance

- PR: #676, misma rama `codex/arch-pos-cash-01`.
- HEAD auditado antes de integrar: `f39f0d6eaddfa976287fbcb47562c9940f9f898a`.
- BASE anterior: `7b774b1f6381d9c62c493afa3eb74cf5e9e5fc62`.
- BASE intermedia indicada en la solicitud: `74eac66c7cdd1c07eac8e2891c1e3ae02f6f736b` (main con #677 y #678 integrados).
- Durante la validación, `origin/main` avanzó mediante #679 a `98f4f728b2959e496252194f86b343d845215f7d` y luego mediante #680 a `790126f4b25115c6628e56bd11238e6134188d4f`. El delta de #680 cambia cinco rutas de interfaz ecommerce, sin migraciones ni solapamiento con las 45 rutas de #676; se integró con merge normal.
- BASE efectiva final: `790126f4b25115c6628e56bd11238e6134188d4f` (main con #677, #678, #679 y #680 preservados).
- Merges normales: `c544472c16562f8cf311194cbe465980bc39ef94` integra la BASE intermedia; `52853c4045db55505f94fc3bbae90cdee5cafb15` integra la BASE con #679; `41e386e52c3e08c6ef3e9c65207bc330d392e342` integra la BASE actual con #680. Sin conflictos ni reescritura del historial remoto.
- HEAD de código y pruebas integradas: `41e386e52c3e08c6ef3e9c65207bc330d392e342`. El SHA remoto y los checks habituales de esta integración se registran al cerrar CI.

El diff previo al merge no compartía rutas con los 12 archivos de #678 ni con las cinco rutas del delta de #680. Se preservaron íntegramente #677, #678, #679 y #680, incluidas sus funcionalidades ecommerce y la migración ya aplicada de #678; no se volvió a aplicar ni modificar ninguna migración. No se modificó código productivo POS: los cambios de esta intervención actualizan únicamente mocks, fixtures y expectativas de pruebas para el contrato ya vigente.

### Clasificación y resolución de los 25 targets

Los artefactos existentes de Shared Terminal ActorRuntime (`49470291878`) y PR127 Global Comparison (`49470291940`) clasificaron 25 regresiones semánticas estables. Se reprodujeron las tres suites afectadas. Las 25 identidades coinciden con targets del artefacto y pasan en el candidato focalizado: 61/61 pruebas, 0 fallos. Las 25 se clasifican como **fixture incompatible**; no quedó ningún defecto de ejecución reproducible.

| Archivo | Targets CI resueltos | Clasificación | Causa acreditada y corrección |
| --- | ---: | --- | --- |
| `useTableManagement.cloudReservations.integration.test.jsx` | 14 | Fixture incompatible | Mock del tenant incompleto (`getState` ausente), estado de app no listo, fixtures Free sin identidad/capacidades explícitas y estación Cloud sintética no canónica. Se completaron los prerrequisitos reales de tenant/licencia y se usó una identidad canónica Cloud. |
| `useTableManagement.ecommerce.test.jsx` | 7 | Fixture incompatible | El mock exponía `canUseCloudSplitTableSale`, método que el hook ya no usa. Se implementaron captura, comparación y resolución Local/Cloud/no disponible, con licencia, plan, tenant y capacidades explícitas; las expectativas ahora verifican el resolver y la sesión/estación fresca del contrato vigente. |
| `useTableManagement.multiDevice.integration.test.jsx` | 4 | Fixture incompatible | El mock de caja seguía el método retirado y algunos tests simulaban Local con licencia inválida. Se modelaron las tres autoridades, Cloud con conflicto de versión, Free/Local válido y la autoridad indeterminada; se mantuvieron las aserciones de actor, sesión, estación, permisos, transacción y ausencia de escrituras. |

Targets de `cloudReservations` (14):

1. `pull after Cloud settlement does not restore A and still preserves B`.
2. `Cloud settlement reconciles recipe components once and pull does not resurrect them`.
3. `local Split Bill settles through the hook and cleans runtime without releasing the other table`.
4. `QA-07: reconciles once and cleans runtime without CRITICAL_COMMITTED_UNDERFLOW`.
5. `two tables sharing a product keep Mesa B reservation through settlement, cleanup and reload`.
6. `precommit failure retains the table and its reservation for a successful retry`.
7. `keeps a confirmed sale when postEffects fails, without recobro or cancellation`.
8. `keeps a confirmed sale when refreshData fails, without recobro or cancellation`.
9. `keeps a confirmed sale when closeModal fails, without recobro or cancellation`.
10. `keeps a confirmed sale when fetchActiveTablesCount fails, without recobro or cancellation`.
11. `BY_ITEMS reconciles a multi-product parent once and preserves another table`.
12. `equal_payment uses one commercial sale and one parent reconciliation`.
13. `custom_payment uses one commercial sale and one parent reconciliation`.
14. `reconciles batch reservations once and keeps the other table and parent aggregate intact`.

Targets de ecommerce (7):

1. `handles a returned split auth failure without exposing its code or retrying payment`.
2. `blocks opening and confirming split bill before any operational effect`.
3. `ensures one session for '<percentage> efectivo' when caja is closed`.
4. `ensures one session for 'Free/local <percentage> fiado' when caja is closed`.
5. `ensures one session for 'Pro/cloud <percentage> fiado' when caja is closed`.
6. `ensures one session for 'split mixto efectivo/fiado' when caja is closed`.
7. `does not ensure another session when caja is already open, and fiado stays non-cash`.

Targets multi dispositivo (4):

1. `routes remote split through Cloud and preserves the parent on a server conflict`.
2. `confirma el split local con la sesión y estación frescas y sin duplicar al reintentar`.
3. `persiste 'equal_payment' con pagos y caja atribuidos en Dexie`.
4. `persiste 'custom_payment' con pagos y caja atribuidos en Dexie`.

Se añadió además una prueba focal de autoridad indeterminada: el checkout queda bloqueado antes de resolver una ruta, no cae a Local y conserva la mesa e inventario sin escrituras. El diferencial CI contabiliza 26 firmas raw para los 25 targets estables porque una firma parametrizada se repite; no se relajan umbrales ni se omiten pruebas.

### PR127 — causa de la corrida y controles conservados

El log de `49470291940` confirma que ambos pasos, `Checkout PR head` y `Checkout main base`, finalizaron correctamente con `fetch-depth: 0`; no hubo error de shallow clone ni de ascendencia. El artefacto `global-comparison.md` registra 45 fallas exactas compartidas, 26 firmas candidate-only, 25 targets candidate-only estables, 0 fallas baseline flakey y 0 identidades sin resolver. `Normalize and compare failures` falló porque los 25 targets excedieron el límite de seguridad del comparador (10). El gate se bloqueó por las regresiones de pruebas descritas arriba, no por infraestructura.

`.github/workflows/pr127-global-comparison.yml` conserva `fetch-depth: 0` tanto para candidato como para BASE. No se cambiaron comparadores, verificaciones de ascendencia, manifiesto, aserciones, umbrales ni workflows.

### Validaciones de integración

| Comprobación | Resultado |
| --- | --- |
| Reproducción de los 25 targets CI | **PASS**; 25/25 identidades presentes y aprobadas en las tres suites; 61/61 pruebas focales, 0 fallos. |
| Pruebas de integración de #680 afectadas por la nueva BASE | **PASS**; `ProductShareMenu`, `PublicProductCard` y `EcommercePortalSettings`, 64/64 pruebas. |
| Autoridad Local, Cloud e indeterminada | **PASS**; mocks con scopes/licencias/capacidades explícitos; Cloud conserva el conflicto de versión y Local exige licencia Free válida, sesión/estación actuales. Rechazo indeterminado probado sin fallback ni escrituras. |
| Evidencia previa POS-08 a POS-11 | Reutilizada: 307 pruebas aprobadas; su lógica productiva no cambió. |
| Evidencia previa POS-12 | Reutilizada: 112 pruebas aprobadas; su lógica productiva no cambió. |
| ESLint focal de los tres mocks POS y componentes/pruebas afectados por #680 | **PASS**; sin errores ni avisos. |
| `git diff --check` | **PASS** antes y después del cierre documental. |
| Build administrativo con variables sintéticas de CI | **PASS**; 3,731 módulos transformados. |
| Postbuild | **PASS**; 28 assets de startup; 4 assets de bot y 27 dependencias estáticas verificadas. |
| Build Store | **PASS**; 1,868 módulos transformados. |
| Arquitectura PWA con builds requeridos | **PASS**; 2 suites, 26 pruebas; presupuesto, cierre offline, startup y ausencia de worker/manifest en Store. |
| Precache de BASE efectiva `790126f` | 6,608,967 bytes; 30 JavaScript; mayor JavaScript 2,822,281 bytes; 38 URLs únicas. |
| Precache combinado candidato | 6,649,242 bytes; +40,275 sobre BASE y 758 bajo el límite fijo de 6,650,000. Incluye 30 JavaScript (máximo 48), archivo mayor de 2,831,020 bytes (límite 3,145,728) y 38/38 recursos offline. No se aumentó el presupuesto ni se excluyeron recursos. |
| PR127 Global Comparison tras correcciones de fixtures (`49481806837`, HEAD `edb71cda`) | **PASS**; comparación global y gate aprobados. ActorRuntime y los workflows habituales sobre HEAD `41e386e5` se esperan tras publicar la integración; no se repiten suites globales localmente. |
| Migraciones, escrituras financieras productivas, funcionalidades de #677/#678, merge a main y deployment | **NOT RUN**; fuera del alcance y restringidos. |

El build emitió avisos de anotaciones de Rollup y patrones opcionales de Workbox sin coincidencia, también observables en el build de la BASE; no bloquearon build, postbuild ni arquitectura PWA. El precache queda a 785 bytes del máximo, por lo que una modificación de assets requerirá volver a medirlo; el resultado medido actual cumple el límite sin cambios de presupuesto.

### Cierre, CI y QA manual

- Estado del PR antes del push de este cierre: abierto, sin merge.
- BASE efectiva final: `98f4f728b2959e496252194f86b343d845215f7d`.
- HEAD remoto final, commit y checks de GitHub: se confirman en la verificación final de GitHub; el HEAD de código/pruebas anterior no recibe cambios funcionales posteriores.
- Dictamen local: **PASS** en los 25 targets y validaciones focales; dictamen global pendiente del CI final del PR.
- No hubo migraciones ni escrituras financieras productivas; no se creó PR y no se hizo merge/deployment.

Escenarios acotados pendientes para Muse, con datos sintéticos: (1) split Cloud autorizado y conflicto de versión sin alterar la mesa; (2) split Free/Local con sesión y estación propias y sin duplicación; (3) autoridad indeterminada bloqueada sin fallback Local ni escrituras; (4) pedido ecommerce bloqueado antes de efectos de caja/venta.

## Cierre de POS-12 — registro de la fase anterior

## Cierre final de integración #676 — POS-12 y PR127

Este bloque registra la intervención final sobre el mismo PR #676. Los registros históricos de POS-08 a POS-11 se conservan; esas soluciones no se reabrieron. La BASE efectiva es `7b774b1f6381d9c62c493afa3eb74cf5e9e5fc62` (la `main` verificada con #677 integrado). Se integró mediante merge normal en `00f38bf0b9ad1cf3424fc6002bbbb2bc51e0532d`, cuyo primer padre es el HEAD auditado `19189d445cbf877440893939c333f8044480ec01` y segundo padre la nueva BASE. La auditoría previa confirmó cero rutas compartidas entre #676 y #677; la migración comercial de #677 queda intacta y no se reaplicó. No se reescribió el historial remoto.

### POS-12 — Adopción histórica recuperable

La garantía autoritativa ya existía en el RPC: valida contexto y owner, limita la sesión por tenant/licencia y a una sesión abierta legacy sin owner, exige `expected_version`, serializa la adopción con `FOR UPDATE`, evita una segunda sesión canónica abierta y registra el resultado por clave idempotente. El replay de una clave completada devuelve la respuesta guardada. Por eso no se cambió SQL/RPC/RLS ni se creó un ledger o migración nuevos.

La brecha estaba en el cliente: cada llamada generaba una clave nueva y una respuesta perdida o una proyección fallida no dejaba una recuperación durable que impidiera una nueva mutación. El cliente ahora conserva el intento en el `financial_intents` existente, ligado a tenant/licencia, actor, sesión de actor, dispositivo, estación, caja, versión e idempotency key. Reserva y lease serializan dobles pulsaciones; un cambio de autoridad no muestra ni reutiliza la clave. Los errores previos al despacho se liberan como no enviados; rechazos deterministas acreditados se distinguen de fallos de transporte/servidor inciertos; estos últimos quedan bloqueados para recuperación. Una confirmación remota conserva su recibo antes de proyectar; si la proyección falla, reintenta solo la proyección local desde ese recibo. Para resultados inciertos se conserva la misma clave y el servidor resuelve mediante replay/estado idempotente, sin crear una mutación con una clave nueva. La pantalla presenta “Verificar resultado pendiente” solo al origen autorizado y también muestra intents aunque la sesión legacy ya no aparezca en la consulta.

La cobertura focal demuestra doble pulsación, respuesta perdida con la misma clave y versión, cambio de actor/estación/autoridad, recuperación del recibo tras recarga sin repetir RPC, fallo pre-despacho y rechazo remoto acreditado. La protección reside en el repositorio y el intent durable, no en el texto de la UI.

### PR127 — historial verificable

Los logs de la fase anterior confirmaron que ambos pasos checkout (`PR head` y `main base`) usaban `fetch-depth: 1`; el exportador OSS ejecuta `git merge-base --is-ancestor` para el commit `b7c3f2be384d76c9cbb1a2b352aba383de78d718`, ausente del clon superficial. Esa corrección de infraestructura fija `fetch-depth: 0` en ambos checkouts. En el run actual `49470291940`, ambos checkouts profundos finalizaron; la comparación se bloqueó por 25 targets candidate-only sobre el límite 10, según la sección de cierre actual. Comparadores, aserciones, pruebas, manifiesto y gate siguen intactos.

### Validación final de la integración

| Comprobación | Resultado |
| --- | --- |
| POS-08 a POS-11 | Evidencia previa reutilizada: 307 pruebas aprobadas; el merge no tocó sus archivos. |
| Pruebas focalizadas POS-12 | PASS; 5 archivos, 112 pruebas. |
| ESLint focal | PASS; cero errores y avisos en los archivos modificados de código/pruebas. |
| `git diff --check` | PASS tras el cierre documental. |
| Build admin | PASS; 3,731 módulos transformados con las variables sintéticas equivalentes a CI. |
| Postbuild | PASS; 28 assets de startup, auditoría de rutas Local sin faltantes, 4 archivos de bot y 27 dependencias estáticas verificadas. |
| Build Store | PASS; 1,868 módulos transformados. |
| Arquitectura PWA integrada | PASS; 6 archivos, 46 pruebas, incluyendo presupuesto, cobertura offline y Store sin worker/manifest. |
| Precache BASE efectiva (`7b774b1`) | 6,608,383 bytes; 30 JavaScript; mayor archivo JavaScript 2,821,697 bytes. |
| Precache combinado candidato | 6,648,662 bytes; incremento de 40,279 bytes sobre BASE y 1,338 bytes bajo el límite fijo de 6,650,000. Incluye 30 JavaScript (máximo 48); mayor JavaScript 2,830,440 bytes, bajo el límite individual de 3 MiB. No se aumentó el presupuesto. |
| PR127 | Causa confirmada en logs; ascendencia del commit `b7c3f2be384d76c9cbb1a2b352aba383de78d718` verificada localmente en candidato y BASE; el resultado de cierre se valida en los checks del HEAD final. |
| CI completo sobre HEAD final | Fuente de verdad: los checks asociados al HEAD final en el mismo PR #676; no se ejecutan suites globales localmente. |
| Migraciones, operaciones financieras productivas, merge a main y deployment | NOT RUN; fuera de alcance y expresamente restringidos. |

El QA manual visual y funcional corresponde a Muse. Para POS-12 debe probar doble clic; pérdida de respuesta después del despacho; recarga y recuperación de proyección desde recibo; cambio de actor/tenant/dispositivo/estación antes de recuperar; y que resultados inciertos no habiliten una adopción nueva. Usar únicamente fixtures, sin operaciones financieras productivas.

**Registro histórico de la fase anterior:** PASS técnico en `6ed83d5876ad7611ac2174a15fdf540ab89f6e9d`; sus workflows y diferencial siguen descritos abajo como evidencia de esa fase. La reanudación específica de POS-08 a POS-11 se registra a continuación.

## Reanudación POS-08 a POS-11

La interrupción dejó cambios locales sin commit en el checkout `codex/arch-pos-cash-01`. Se verificaron `git status`, `git diff` y `HEAD` antes de intervenir: los 15 archivos existentes estaban en la rama correcta sobre `bfbc1d946f88255d0dc8b6afcbf02053ff3f8810`. Se conservaron y completaron; no se reinició la implementación. La corrección adicional de fixtures de split mantiene explícitas la sesión, estación y el actor requeridos por las nuevas comprobaciones.

- HEAD auditado y padre de esta intervención: `bfbc1d946f88255d0dc8b6afcbf02053ff3f8810`.
- Commit de código y pruebas: `da7dda04880524a30db8fced48f70a3c636923cd`.
- Corrección posterior de POS-11: `1e51a7dda7ba378a10b179613f555c4e0e818a32`; deja que la primera identidad de estación Cloud, ya autenticada, fije el vínculo local aún no resuelto. Se conserva el rechazo de deriva canónica posterior.
- Rama: `codex/arch-pos-cash-01`; PR #676, abierto y sin fusionar.
- Diff acumulado frente al HEAD inicial: 18 archivos, 1,357 inserciones y 158 eliminaciones.
- Sin cambios a migraciones, RPC/SQL/RLS ni workflows; tampoco operaciones financieras productivas, adopciones reales, cambios de plan ni merge. No se inició despliegue manual o de producción; el check Vercel que GitHub asocia al PR terminó PASS.

### Resolución por hallazgo

- **POS-08 — autoridad en división de cuentas:** `useTableManagement.js` captura la autoridad antes del preflight y envía snapshot, actor, sesión y estación. `splitOrderService.js` exige autoridad Local o Cloud explícita en el servicio, vuelve a validar Local dentro de la transacción y bloquea la ruta Cloud si no puede acreditarse. `salesCloudCashierService.js` revalida el contexto antes del despacho Cloud y conserva los guards de restaurante, versión, estación, sesión, créditos e idempotencia. La cobertura incluye Local acreditado, autoridad indeterminada, sin fallback al deshabilitar Cloud y cambio de autoridad en el límite transaccional.
- **POS-09 — convergencia de proyecciones:** `cashLocalRepository.applyCloudCashFinancialProjection` compara y reconcilia sesión y movimiento por separado en una transacción Dexie. Conserva versiones Cloud iguales o superiores, aplica la fila confirmada ausente si su identidad coincide y rechaza actor/estación/objeto incompatibles o filas Local protegidas. La prueba de IndexedDB verifica recuperación idempotente, rollback si cambia la autoridad y que la reparación no reenvía el RPC.
- **POS-10 — adopción histórica de Caja:** `cashRepository` transmite el handle y `cashCloudRepository.adoptLegacyCashSession` lo consume. La validación se ejecuta antes de preparar auth, después de esperas y en el callback inmediatamente previo al RPC; la proyección vuelve a comprobar el contexto y mantiene la evidencia de resultado incierto sin iniciar otra adopción. Los tests prueban cero RPC ante handoff previo al despacho, adopción autorizada y conservación del resultado cuando el límite financiero rechaza.
- **POS-11 — estación financiera:** `assertCashStationCurrent` compara por dominio de autoridad (Cloud canónico o Local), y de forma independiente el dispositivo. La primera prueba Cloud autenticada se acepta solo si la identidad local está sin resolver y no hay estación canónica vigente, y se fija para el despacho. La falla de CI mostró que `getCurrentCashSession` no declaraba esa resolución inicial permitida: confundía la estación remota autenticada con deriva, dejaba Caja en solo lectura e impedía ecommerce antes del RPC. Ahora propaga el permiso solo en esa verificación. La prueba nueva ejercita el flujo `getCurrentCashSession` y verifica el vínculo C1/dispositivo; C1→C2 con el mismo fingerprint, cambio Local o de autoridad, y estación sin prueba canónica siguen bloqueados.

### Validación de la reanudación

| Comprobación | Resultado |
| --- | --- |
| Pruebas focalizadas POS-08 a POS-11 y límites de escritura | **PASS**; 13 suites, 307 pruebas tras la corrección. |
| Arquitectura PWA administrativa y recuperación de rutas | **PASS**; 2 suites, 26 pruebas. |
| ESLint focal de los archivos afectados y de POS-11 corregido | **PASS**; cero errores, dos avisos no bloqueantes del primer conjunto (dependencia innecesaria de hook y argumento histórico sin uso). La corrección POS-11 pasa sin avisos. |
| ESLint global del repositorio | **FAIL**; 164 errores y 159 avisos fuera del conjunto modificado; el lint focal confirma cero errores en esta intervención. |
| Build administrativo con variables sintéticas del workflow | **PASS**; 3,729 módulos transformados. Postbuild: **PASS**, 28 assets de arranque y 27 dependencias estáticas del bot. |
| Build de Store con variables sintéticas | **PASS**; 1,863 módulos transformados; test PWA confirma que no emite worker ni manifest. |
| Precache administrativo | **PASS**; 6,636,551 / 6,650,000 bytes (13,449 bytes libres), 30 JavaScript (máximo 48), chunk mayor 2,827,750 bytes (< 3 MiB). El límite no se amplió. |
| `git diff --check` | **PASS**. |
| CI remoto en `da7dda04880524a30db8fced48f70a3c636923cd` | **FAIL** en Financial Checkout Recovery Acceptance por la resolución inicial de estación POS-11; Local integration y browser offline pasaron. |
| CI remoto en la corrección `1e51a7dda7ba378a10b179613f555c4e0e818a32` | **PASS**: Financial Checkout Recovery Acceptance (PostgreSQL, integración Local y browser offline), FREE Local Product Authority, PWA update validation, HOTFIX Dexie Recovery, Customer Messaging Phase 4 y Vercel. **PENDIENTE**: Shared Terminal Actor Runtime Validation. |
| PR127 Global Comparison en `da7dda` y `1e51a7d` | **FAIL** en ambas corridas: el workflow hace checkout con profundidad 1, pero `prepare-oss-release.mjs` exige verificar que `manifest.baseCommit` sea ancestro de `HEAD`. El commit del manifiesto no está en el clon superficial, por lo que la preparación termina con error tanto para el candidato como para `main`; 12 pruebas dependientes quedan canceladas y `Normalize and compare failures` no produce diferencial. Es un bloqueo de configuración del workflow ajeno al diff POS y no se alteró ese workflow en esta intervención. |
| Escrituras productivas, migraciones y QA visual/funcional de Muse | **NOT RUN** por las restricciones de esta intervención; Muse conserva los escenarios manuales indicados al final. |

La compilación administrativa sin variables sintéticas del workflow produjo un precache reducido; no se usó para certificar el presupuesto. Se repitió con `VITE_SUPABASE_URL=https://update-qa.invalid` y `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key`. El build CI-equivalente es el que generó la medición de 6,636,551 bytes y pasó las pruebas PWA.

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
- La transición post-downgrade y las alertas de antigüedad no se modificaron. POS-10 solo reforzó los guards del mecanismo existente de adopción histórica; la causa del antecedente CASH-AUTHORITY-REVIEW-01 sigue sin acreditarse y no se reconstruyó ni alteró ninguna sesión.

## Archivos modificados

- `src/services/auth/financialDataAuthority.js` y su prueba.
- `src/services/cash/cashActor.js`, `cashFinancialGate.js`, `cashRepository.js`, `cashLocalRepository.js` y pruebas asociadas.
- `src/hooks/useCaja.js`, su prueba de recuperación y `src/pages/CajaPage.jsx`.
- `src/services/sales/processSaleCore.js`, `src/services/salesCloud/salesCloudCashierService.js` y pruebas de POS/checkout ecommerce.
- Fixtures de aceptación sintéticos de Local, Shadow y Cloud, y el probe ecommerce/PostgreSQL adaptado al callback real de checkout.
- Fixture de recuperación de crédito con estado de aplicación y plan Cloud explícitos; en handoff restaura la identidad antes de `appStatus: 'ready'` conforme al guard de Zustand.
- Probe de reembolso con diagnóstico de autoridad financiera para el rechazo de recuperación por actor distinto.
- Fixture `scripts/qa/single-instance-f012d2/actual-read.test.jsx` con licencia Free sintética y tenant activo concedido, para que el test de lectura Local ejercite autoridad Local acreditada.

En la fase anterior no se cambiaron migraciones, `cashCloudRepository.js`, permisos SQL/RLS, `kitchenAccess.js`, conciliación post-downgrade, datos productivos ni reglas monetarias. La continuación POS-10 cambia únicamente el límite JavaScript existente de adopción en `cashCloudRepository.js`; no cambia el RPC ni realiza adopciones productivas.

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

## CI contra BASE — fase anterior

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
7. POS-08..POS-11 en fixtures: dividir una orden con autoridad Local y Cloud válidas; bloquear autoridad indeterminada y split Cloud deshabilitado sin fallback; proyectar un recibo con sesión/movimiento de versiones distintas sin duplicar RPC; cambiar actor durante preparación de adopción histórica y verificar cero RPC de mutación; aceptar el primer pin Cloud autoritativo y rechazar C1→C2 manteniendo el mismo fingerprint Local.

**Cierre de la fase anterior:** PASS técnico; QA manual de Muse pendiente y no certificado. La reanudación POS-08 a POS-11 y su CI final quedan registrados en la sección inicial de este mismo informe.
