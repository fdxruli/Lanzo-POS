# ARCH-BACKEND-AUTHORITY-01 — Consolidación de autoridad backend

## A. Resumen ejecutivo

Esta intervención revisó la frontera de autorización del backend contra la BASE productiva y corrigió dos hallazgos confirmados:

- **BACK-01 — Defaults de ejecución futuros:** las funciones PostgreSQL creadas por `postgres` heredaban `EXECUTE` para `PUBLIC` si una migración olvidaba declarar sus grants. No se acreditó un bypass en las funciones actuales por este default. Una migración aditiva revoca únicamente ese permiso predeterminado para funciones futuras de `postgres`; conserva grants explícitos existentes y defaults de `service_role`.
- **BACK-02 — Subida de imágenes por propósito:** `authorize-image-upload` validaba licencia, dispositivo y sesión, pero no aplicaba el permiso del actor a cada propósito ni el entitlement avanzado de branding para `business-cover`. Un staff podía solicitar un token firmado para propósitos fuera de sus permisos; una licencia Free podía obtener un token para portada avanzada. Se corrigió el límite server-side antes de emitir el token.

Se reutilizan el entitlement canónico `private.license_entitlement_state_v1`, el contexto validado por `public.validate_pos_rpc_rate_limit_context`, el contrato de actor compartido y las autoridades de dominio ya establecidas. No se creó un segundo sistema de permisos. No se modificaron políticas comerciales, datos de licencias, ventas, caja, inventario, farmacia, pedidos ni registros históricos.

La auditoría catalogó RPC, grants, RLS, `SECURITY DEFINER`, Storage, Realtime y funciones relevantes de los dominios anteriores. Las señales de advisor se trataron como indicios, no como vulnerabilidades automáticas. No se confirmó un bypass adicional en las rutas revisadas de ecommerce, FIN01/recuperación, realtime, sincronización, productos/inventario o farmacia.

**Dictamen:** candidato implementado y listo para auditoría independiente, con dos hallazgos confirmados corregidos. Pasaron las suites focalizadas, builds, empaquetado Store, fixture PostgreSQL 17.6 y workflows específicos de autoridad, tenant y aceptación financiera en el commit `5c982a5b8e0b128e81112234f75ed5dcf9dbc3df`. La suite completa repetida en GitHub Actions produjo en BASE y candidato 10,842 aprobadas, 30 fallidas y 52 omitidas de 10,924 en cada una de sus dos repeticiones; el gate diferencial registró cero regresiones nuevas o modificadas y 38 observaciones preexistentes idénticas. El workflow de autoridad pasó `deno check` después de corregir la resolución de su dependencia npm transitiva. La prueba local `publicDeploymentArchitecture` de Store se detiene porque el entorno no tiene Vercel CLI; el preview automático del PR sí completó en Vercel, pero no se abrió. La migración **no se aplicó** a producción: el workflow del repositorio exige `main` y confirmación después del merge, y no se permite fusionar antes de la auditoría. No se hizo deployment de producción ni se desplegó Edge Function.

## B. Contrato de autoridad

El orden de decisión mantenido por los dominios es:

1. Identificar tenant/licencia desde credencial acreditada por el servidor, no desde un UUID del payload.
2. Resolver ciclo de vida y capacidades con el entitlement canónico y los overrides vigentes. `active`, `grace_period`, `expired` y `administratively_blocked` conservan su semántica actual; la gracia continúa siendo de siete días.
3. Validar dispositivo, modo, actor activo, sesión vigente y permisos efectivos usando la sesión actual. Los metadatos editables del JWT no otorgan permisos Lanzo.
4. Aplicar autoridad de datos y dominio (procedencia, tenant, licencia, rubro/capacidad específica y ownership) en la operación que lee o escribe.
5. En operaciones financieras, comprobar permiso de la mutación y restricciones transaccionales (Caja/estación, versión, hash, idempotencia, estado, bloqueo y recibo). Recuperar un recibo confirmado no crea autorización para una mutación nueva.

La compatibilidad técnica negociada en sync no amplía entitlement. Un timeout no transforma Cloud en Local. Las rutas públicas de tienda exponen solamente proyecciones públicas autorizadas y el token/alias de tracking no concede permisos administrativos.

### Matriz de autoridad observada

| Dominio y fronteras revisadas | Autoridad existente aplicada | Lectura / escritura / recuperación | Resultado de esta intervención |
|---|---|---|---|
| Licencia y capacidades | `private.license_entitlement_state_v1(uuid)`; features de plan combinadas con override de licencia; estado de ciclo de vida | Estado y feature canónicos; ausencia/invalidez no se transforma en permiso general | Contrato preservado; sin cambios comerciales. Free activo expone branding básico, layout de plantilla y compartir producto deshabilitado; Pro activo expone avanzado, layout avanzado y compartir habilitado. `basic_monthly` está inactivo y sin licencia activa observada. |
| Admin, Staff y terminal compartida | `private.resolve_device_actor_session`; `public.validate_pos_rpc_rate_limit_context`; `private.assert_pos_permission`; SHARED.TERMINAL.2 | Tenant proviene de licencia validada; sesión activa y dispositivo/modo se vinculan al actor; Staff requiere permiso booleano estricto | Sin bypass nuevo confirmado. En Storage ahora se consumen `actor_permissions` del contexto validado y se comprueba compatibilidad actor/modo antes de autorizar. |
| Productos, categorías e inventario | Wrappers product/inventory R2D, `validate_product_inventory_actor`, `assert_product_actor_authority`, `assert_inventory_actor_authority`; ownership por `license_id` | Cambios de producto/inventario aplican permisos distintos, versiones, procedencia y relaciones; operaciones Local permitidas no requieren inventar autoridad Cloud | Contrato ARCH-PRODUCT-DOMAIN-01 preservado. No se alteraron productos, lotes, rubros o datos históricos. |
| Farmacia | Contratos FARMACY F01/F02 y validaciones por producto/lote/receta/FEFO | Clasificación sanitaria acreditada y requisitos conservados; ausencia de dato sanitario no se infiere como “no regulado” | Sin bypass adicional confirmado; sin cambios sanitarios ni datos de Nexo/Muse. |
| POS, Caja, crédito y FIN01 | `pos_execute_financial_operation_v2`, FIN01 admission/core, request hash, idempotencia, actor/dispositivo, sesión de Caja/estación y versiones | Nueva mutación y recuperación tienen contratos separados; recibo usa tenant y origen de actor/dispositivo y no vuelve a ejecutar la operación | FIN01, POS-12, HOLD y contratos de recuperación preservados. No se ejecutaron operaciones financieras productivas. |
| Reportes | `pos_get_sales_final_history_unlimited_v2` | Aunque anon tiene `EXECUTE`, la función valida contexto, capability de reportes, permiso/scope del actor, tenant y máximo de página | Exposición deliberada del transporte acreditada; no es un bypass por el nombre “unlimited”. |
| Sync / snapshots / pull | `validate_pos_sync_context`, FIN01, RPC v2, ACK/cursor y contratos de inventario | Transporte y capacidades negociadas no reemplazan entitlement; versiones, tenant y recibos limitan la proyección | Sin cambio de protocolo ni cursores; no se reseteó IndexedDB, outbox ni ledger. |
| Restaurante, pedidos y ecommerce | `private.ecommerce_admin_authorize_v2`, validadores de actor y RPC versionadas; proyecciones públicas vigentes | Cocina Local sigue por rubro/autoridad local; Cloud, pedidos y checkout conservan sus límites; checkout público crea pedido, no venta financiera directa | Sin bypass adicional confirmado. HOLD, POS-ECOM-RECOVERY-01, límites Free/Pro, compartir y alias públicos se preservan. |
| Realtime | Helpers `can_access_pos_realtime_topic` y `can_access_license_realtime_topic`; políticas de topics privados | Tenant/topic, token de seguridad, dispositivo activo, entitlement y capacidad se validan server-side; el evento solo dispara una lectura autoritativa | No se confirmó lectura cruzada ni ampliación de autoridad. |
| Storage / Edge Function | `authorize-image-upload` con JWT de Edge Function y RPC canónica de contexto; RLS de `storage.objects` | Tenant path con hash de licencia; la emisión de URL firmada exige ahora propósito, actor/permisos, modo y capacidad | BACK-02 corregido en candidato; acceso público de lectura de bucket `images` y uploads por signed URL conservados. |
| Grants y funciones PostgreSQL | `pg_catalog`, ACL efectivos, ownership, `search_path`, `supabase/config.toml` y migraciones | RLS/grants se evalúan juntos. Privado no expuesto por REST no equivale a ejecutable por API | BACK-01 corrige defaults futuros del owner real `postgres`; no modifica ACL de funciones existentes. |

### Matriz de escenarios sintéticos ejercitada

| Escenario | Fixtures/identidades | Resultado acreditado |
|---|---|---|
| Free y Pro con capacidad efectiva distinta; expiración, gracia, suspensión, downgrade y restauración | Contratos `license-effective-features-creation`, `license-expiry-entitlement`, `license-expired-material-downgrade` y `license-expiry-scheduler`; licencias productivas consultadas en agregado, sin IDs | Free no obtiene branding avanzado/compartir; Pro conserva capacidades; ciclo de vida y recuperación preservan historia. 54 pruebas Node focalizadas pasaron. |
| Separación de dos tenants locales y sus outboxes | `TENANT_A` / `TENANT_B` y `ACTIVE-A` / `FOREIGN-B` en `tenantScopedStorage.test.js` y `localTenantRecoveryPlan.test.js` | Tenant B y metadatos manipulables no atribuyen filas de A; backup de A no revela borradores B. Incluido en el paso CI “Tenant isolation and recovery regression”, que pasó. |
| Permisos de actor y dispositivo | Admin/Staff; `admin_only`, `staff_only`, `shared`; `products`, `settings_data`, `settings`, `ecommerce` verdaderos, ausentes y con tipo inválido | El endpoint usa permisos del contexto de sesión validado; Staff no puede sustituir un permiso faltante ni usar modo incompatible. 8 escenarios de política Node y las regresiones SHARED.TERMINAL.2 pasaron. |
| Aislamiento financiero y recuperación | FIN01, Caja, estaciones, hash, idempotencia, recibos y datos sintéticos de las suites financieras/Cloud | Los contratos focalizados y acceptance de recuperación se ejecutan en el job PostgreSQL de CI; no se usaron operaciones ni datos de clientes productivos. |

## C. Hallazgos

### BACK-01 — `PUBLIC EXECUTE` era el default para futuras funciones

- **Severidad:** media; hardening preventivo de la frontera API, sin bypass actual atribuido al default.
- **Causa raíz:** el default global PostgreSQL concede `EXECUTE` sobre funciones a `PUBLIC`. La configuración efectiva de `postgres` añadía grants para `service_role`, pero no retiraba ese permiso global.
- **Evidencia:** inspección read-only de `pg_default_acl`, `acldefault`, owners, ACL efectivos e historial productivo. Las funciones actuales revisadas tienen grants ACL deliberados; el riesgo es una función pública futura creada por `postgres` con migración incompleta. La migración no altera ACL preexistentes.
- **Impacto:** una nueva RPC podría quedar invocable por anon/authenticated si su migración olvidara `REVOKE/GRANT`, incluso con un cuerpo que no estuviera diseñado como API.
- **Solución:** `20261216031734_backend_authority_safe_defaults_v1.sql` ejecuta `ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`. No toca tablas, secuencias, `service_role`, schema usage ni funciones existentes.
- **Prueba:** fixture limpia PostgreSQL 17 crea una función antes y otra después, un RPC explícito anon-only, tabla y secuencia. Comprueba que la función preexistente y excepción anon-only no cambian, futuros RPC no son ejecutables por anon/authenticated y `service_role` conserva los defaults actuales. Contrato Node estático: 2 pruebas.
- **Resultado:** corrección incluida; la fixture SQL pasó en el job PostgreSQL 17.6 del PR. La migración no está aplicada a producción.

### BACK-02 — `authorize-image-upload` no autorizaba cada propósito

- **Severidad:** media.
- **Causa raíz:** la función comprobaba la licencia/dispositivo/sesión y rate limit, pero ignoraba `actor_permissions` y `features` devueltos por el validador canónico antes de emitir un signed upload token.
- **Evidencia:** comparación read-only de la fuente Edge desplegada v31 (coincidía con BASE) contra el endpoint en repositorio; contratos de producto, ecommerce y `ecommerce_admin_authorize_v2`; `storage.objects` no permite escritura directa a anon/authenticated. La URL firmada es bearer por hasta dos horas y permite usar el objeto exacto sin autenticación adicional.
- **Impacto:** Staff podía conseguir un token para cargar imagen de producto/categoría/restaurante sin `products=true`, o un logo sin `settings_data` para el escritor de perfil ni `settings=true` + `ecommerce=true` para el escritor del portal. Cualquier Admin podía obtener portada aunque `ecommerce_branding_customization` no fuese `advanced`, incluido Free. Esto permitía una carga pública huérfana; **no** se acreditó por ello escritura de producto, cambio de configuración del portal ni mutación financiera. La persistencia del portal ya conserva su gate propio.
- **Solución:** extraer `authorizationPolicy.mjs` reutilizable. Antes de `createSignedUploadUrl`, exige contexto actor/modo compatible; Staff requiere permisos booleanos estrictos por propósito; logo de perfil requiere `settings_data` (igual que `save_business_profile_secure`), logo de portal requiere `settings` y `ecommerce`, y portada también requiere feature efectiva exactamente `advanced`. La alternativa legacy que solo muestra la interfaz no sustituye el permiso que exige el escritor backend. `profile-image`/`misc` quedan Admin-only porque no hay permiso funcional definido ni callsite autorizado de Staff. Logo no requiere branding avanzado, de acuerdo con su uso general y Free. No se confía en campos enviados por cliente para actor/permisos.
- **Prueba:** 8 pruebas Node cubren Admin, Staff autorizado/denegado, contrato de perfil y ecommerce, permisos omitidos o con tipo/string incorrecto, actor/modo incompatible, feature ausente/null/boolean/texto/basic, y rechazo antes de pedir URL firmada. Tests de servicio existentes de imagen/actor y contrato SHARED.TERMINAL.2 se ejecutaron también.
- **Resultado:** corrección incluida. No se desplegó Edge Function.

### Sospechas revisadas y descartadas

- **SECURITY DEFINER ejecutables por anon (238 en el inventario inicial):** el grant por sí solo no confirma vulnerabilidad en Lanzo, porque varios RPC requieren licencia/dispositivo/sesión y permisos de negocio. Las definiciones revisadas tienen `search_path` vacío y los wrappers relevantes ejecutan esa autorización. No se hizo una revocación masiva.
- **Ocho helpers `private` con `EXECUTE` efectivo de anon:** `private` no concede `USAGE` a anon/authenticated/service_role y no está expuesto por PostgREST. No son invocables a través de la API configurada por esos roles.
- **`pos_get_sales_final_history_unlimited_v2`:** acceso de transporte público deliberado con validación de contexto, capability, permiso/scope, tenant y límite de página.
- **RPC públicas ecommerce de catálogo/checkout:** endpoints de storefront documentados; la proyección es pública/sanitizada y checkout crea un pedido, no una operación de venta/caja.
- **Storage público:** lectura pública de bucket `images` es parte del contrato de URLs públicas. No se hallaron grants/policies de escritura directa a anon/authenticated; subida pasa por función firmada y RLS.
- **Advisors PostgreSQL:** 74 informativos RLS sin policy, 77 FKs sin índice detectado y 63 índices no usados. No demuestran por sí solos rutas accesibles, consultas problemáticas ni que el índice sea útil. No se agregaron índices ni se removieron grants por esos conteos.

## D. Cambios, compatibilidad y migración

### Archivos principales

- `supabase/functions/authorize-image-upload/index.ts`: invoca la política después de validar el contexto canónico y antes de solicitar el token de Storage; rechazos usan `STORAGE_UPLOAD_NOT_ALLOWED` sin incluir secretos o permisos en respuesta.
- `supabase/functions/authorize-image-upload/authorizationPolicy.mjs` y su prueba Node: regla pequeña y explícita por propósito.
- `supabase/migrations/20261216031734_backend_authority_safe_defaults_v1.sql`: default privilege global futuro de funciones para owner `postgres`.
- `supabase/tests/fixtures/backend-authority-default-privileges.sql` y `scripts/supabase/backend-authority-default-privileges.node-test.mjs`: prueba ACL de PostgreSQL y contrato estático.
- `.github/workflows/backend-authority-validation.yml`: job aislado en PostgreSQL `17.6`, fixture y contratos.
- `.github/workflows/shared-terminal-device-actor-auth.yml` y `scripts/check-shared-terminal-device-actor-auth.mjs`: contrato de Edge actualizado para exigir la política y los campos canónicos de actor/capacidad.

**Firmas RPC de base afectadas:** ninguna. No hay nueva RPC. El Edge Function conserva nombre, payload, response shape, JWT verification y RPC de contexto existentes. La nueva migración solo cambia defaults de creación futura de funciones bajo `postgres`.

### Ledger y secuencia de release

Project ref comprobado: `odlrhijtfyavryeqivaa`. PostgreSQL productivo: `17.6.1.063` (versión reportada por servidor `17.6`). Ledger consultado en modo solo lectura: 391 migraciones; última versión efectiva `20261215155332`. Se volvieron a contrastar las tres equivalencias históricas indicadas en la solicitud (`20261215030433`, `20261215055748`, `20261215155332`); no se modificaron ni reaplicaron. La versión candidata `20261216031734` no está en ledger porque no se aplicó.

Orden recomendado una vez completada la auditoría independiente y autorizado el release:

1. Merge del único PR a `main` y verificación de SHA efectivo.
2. Desplegar `authorize-image-upload` actualizado, que solo depende de los campos ya disponibles en el validador actual (`actor_permissions`, `features`); no requiere cambio frontend.
3. Ejecutar el workflow manual `supabase-production-migrations.yml` con proyecto `odlrhijtfyavryeqivaa`, SHA exacto y `APPLY 20261216031734`; primero deben pasar el dry-run y la comprobación de versiones pendientes del workflow. No usar `db push` ni reparar el ledger.
4. Verificar presencia de la versión en ledger y el default ACL efectivo mediante consulta read-only. Verificar Edge deployment/version y conservar el estado de salud del endpoint por métricas existentes, sin hacer una venta/carga de prueba en datos reales.

La nueva migración es aditiva y solo afecta a objetos futuros. No necesita revertir datos ni cambia el acceso de funciones existentes. El rollback conservador de la migración es corregir defaults explícitos de una futura RPC, no volver a habilitar `PUBLIC EXECUTE` global. El Edge anterior (v31) puede redeplegarse como último recurso de disponibilidad de carga, pero restablece BACK-02 y requiere compensar con un fix; una reversión de frontend no cambia el backend ni la migración.

## E. Evidencia de validación

### Producción (solo lectura)

- Inventario: 416 funciones `public` (413 `SECURITY DEFINER`), 599 `private` (331 `SECURITY DEFINER`); todas las funciones de esos esquemas consultadas tenían `search_path` explícito seguro. El inventario de referencia encontró 238 SECDEF públicas con `EXECUTE` efectivo anon y 8 en private, sin `USAGE` de private para roles API.
- RLS/grants: 67 tablas de negocio públicas con RLS (4 `FORCE RLS`) y 35 privadas; sin grants directos anon/authenticated de CRUD sobre tablas centrales. Tres tablas ordinarias de private sin RLS no están expuestas ni tienen grants directos de esos roles. `supabase/config.toml` expone `public` y `graphql_public`, no `private`, `storage` ni `realtime`.
- Todos los objetos de aplicación public revisados pertenecen a `postgres`. Defaults actuales de `postgres` preservan grants de `service_role` para funciones/tablas/secuencias; la migración no los retira. `supabase_admin` no es owner de objetos públicos de aplicación; no se intenta modificar defaults del rol administrado por plataforma.
- Storage: bucket público `images`, límite 5 MiB y allowlist de MIME; `storage.objects` RLS sin políticas de escritura a clientes. El Edge `authorize-image-upload` desplegado estaba en v31 con `verify_jwt=true` y fuente igual a BASE.
- Entitlement agregado, sin exponer identificadores: 27 licencias `free_trial` activas (branding `basic`, layout `template_only`, compartir `false`); 2 `pro_monthly` activas (branding/layout `advanced`, compartir `true`); `basic_monthly` inactivo, cero activos.
- Advisors: ningún resultado aislado fue tratado como defecto sin corroborar ownership/ACL/uso.
- Rendimiento: `pg_stat_statements` habilitado; contadores acumulados desde `2026-04-24`. Observación agregada: RPC FIN01 v1 248 llamadas con media DB 2,989.87 ms; v2 6 llamadas con media 3,221.29 ms; `ecommerce_create_order` 87 llamadas con media 365.22 ms. Son promedios históricos acumulados, no medición controlada ni evidencia suficiente de causa. No hay before/after; no se atribuye mejora y no se cambió consulta/índice. Las operaciones de efectos secundarios no se ejecutaron con `EXPLAIN ANALYZE` en producción.
- No se hicieron escrituras comerciales productivas ni se exportaron datos de tenants para fixtures.

### Candidato / pruebas

| Validación | Resultado |
|---|---|
| Contrato de política de subida e integración de endpoint | 8/8 pruebas Node aprobadas. |
| Default privileges, contrato estático | 2/2 pruebas Node aprobadas. |
| SHARED.TERMINAL.2 actor/device contract | Aprobado. |
| FIN01 cloud sync v2 | 7 pruebas aprobadas. |
| Productos/inventario staff authority | 8 pruebas aprobadas. |
| Entitlement expiración + ecommerce product share | 10 pruebas aprobadas. |
| Features de licencia, ciclo de vida, downgrade materializado y scheduler | 54 pruebas Node aprobadas (incluye activos, gracia, expiración, Free lifetime, suspensión/cancelación, expiración materializada y preservación de historia). |
| Permisos de crédito/pagos de cliente y liquidación de restaurante | 15 pruebas Node aprobadas. |
| Farmacia F01 | 4 pruebas aprobadas. |
| Cloud layaways / serialización / recuperación | 44 pruebas aprobadas. |
| Imagen/actor runtime, 4 archivos Vitest | 51 pruebas aprobadas. |
| Arquitectura PWA, 2 archivos | 23 aprobadas, 1 omitida. |
| Node policies combinadas | 10/10 aprobadas. |
| Build administrativo + postbuild con env sintético CI | Aprobados. |
| Store `build:store` | Aprobado: 11 archivos y 1,029,814 bytes. |
| Store `build:store:vercel` / auditoría de empaquetado | Aprobado; 12 archivos staged, 1,029,840 bytes; 3 funciones públicas con dependencias cerradas y sin violaciones. No desplegado. |
| Presupuesto PWA (misma build y env sintético en BASE y candidato) | BASE = candidato: 38 recursos precache, 6,648,835 / 6,650,000 bytes, margen 1,165; 30 JS (límite 48), 5,722,697 bytes JS; chunk mayor 2,830,526 (<3 MiB). No se incrementó presupuesto. |
| Lint de archivos JS/MJS cambiados y `git diff --check` | Aprobados. |
| Fixture SQL PostgreSQL 17.6 | Pasó en el job PostgreSQL 17.6 de GitHub Actions; comprobó ACL preexistentes, excepción anon explícita y defaults futuros para función/tabla/secuencia. |
| `npm run test:ci` en candidato | 10,842 aprobadas, 30 fallidas y 52 omitidas en 906 archivos. Las 30 fallas están en suites preexistentes de caja local, órdenes, modales POS, recibo WhatsApp y `financial-drain`; otras 8 suites fallan por fixtures/entorno (incluido el guard de checkout sucio en el primer run). No es PASS. |
| `npm run test:ci` en BASE con builds generados | 10,842 aprobadas, 30 fallidas y 52 omitidas en 906 archivos. Repitió las mismas 30 fallas de suites preexistentes; `publicDeploymentArchitecture` alcanzó el guard en un checkout limpio y se detuvo por falta de Vercel CLI. La comparación no revela una regresión funcional en la suite amplia. |
| Suite completa repetida en GitHub Actions, BASE exacta | 2/2 repeticiones: cada una 10,842 aprobadas / 30 fallidas / 52 omitidas / 10,924 totales. |
| Suite completa repetida en GitHub Actions, candidato `5c982a5b8e0b128e81112234f75ed5dcf9dbc3df` | 2/2 repeticiones con los mismos conteos: 10,842 / 30 / 52 / 10,924. |
| Gate diferencial de fallos BASE/candidato | Aprobado: 0 regresiones nuevas o modificadas; 38 observaciones de fallo del candidato reproducidas exactamente en BASE, sin mejoras incidentales ni fallas intermitentes clasificadas. El conteo de 38 incluye observaciones a nivel de archivo y no equivale al conteo de pruebas fallidas de Vitest. |
| Arquitectura pública de Store, prueba aislada | En BASE limpio y con builds listos, los tests de build y Git deployment pasan (18). `publicDeploymentArchitecture` requiere además Vercel CLI y acceso al proyecto; no hay CLI local y el test se bloquea antes de ejecutar acciones remotas. No se reporta como PASS. |
| Vercel CLI, PostgreSQL/Docker locales | No instalados. La fixture PostgreSQL se ejecutó en CI; la prueba integral de packaging de preview no llegó a `vercel pull` ni a un deploy y queda condicionada a un entorno con CLI/autenticación Vercel. No se llamaron servicios productivos. |
| `deno check` | El primer job no encontró `npm:@supabase/realtime-js` en modo manual. Se cambió a `--node-modules-dir=none --no-lock` y se precisó el tipo genérico de `writeAudit`; el comando pasó local con Deno 2.9.9 y en el workflow GitHub del commit `5c982a5b8e0b128e81112234f75ed5dcf9dbc3df`. |

El build emitió avisos Rollup de imports dinámicos y Workbox de patrones sin coincidencia también vistos en BASE; no afectaron los gates de build/PWA. El job `Device mode / ActorRuntime / tenant / auth / lint / builds` pasó y cubrió las regresiones de actor, tenant y recuperación indicadas en sus pasos.

## F. BASE, PR, estado y QA

- **BASE efectiva:** `16305280997afed8d5f93b5b6e5aaf2b7d27aa6d`; árbol `e9e4b3b1c65f73b878cd37936da515ff5c5a7882`.
- **`main` verificado al comenzar y antes de editar:** misma SHA que BASE; no estaba adelantado. PR #688 ya estaba incorporado. PRs abiertos inspeccionados eran ajenos a esta intervención.
- **Rama:** `codex/arch-backend-authority-01`.
- **Commit de implementación verificado por CI:** `5c982a5b8e0b128e81112234f75ed5dcf9dbc3df`, árbol `7f5dbb8558a8718f465d4ed3557f83a1d93e195b`. El commit final de este informe añade solo documentación y conserva el alcance del único PR [#689](https://github.com/fdxruli/Lanzo-POS/pull/689).
- **Estado productivo de esta intervención:** migración no aplicada; Edge no desplegado; frontend de producción no desplegado; PR no fusionado. El preview automático del PR completó y no se abrió. Consultas productivas fueron read-only.
- **Rollback/recuperación:** antes del merge, revertir commit/PR de candidato. Después de release, el default ACL no toca objetos existentes; para Edge, rollback de función debe reconocer que restaura una brecha de autorización. No usar reversión frontend como sustituto de rollback backend.

### QA diferencial propuesto tras release autorizado

No se ejecutó QA manual de Nexo ni Muse. La automatización cubre pruebas negativas, aislamiento de permisos y la secuencia de emisión del token.

- **Nexo Free / Lanzo Local:** verificar que catálogo Local e imagen/logo general conservan su uso; la interfaz oculta/deniega opciones Cloud/branding avanzado según contrato; confirmar que `business-cover` no emite token para feature `basic`, y que publicaciones Free/WhatsApp y su límite de diez productos siguen intactos. No guardar una imagen de prueba sobre un registro real; revisar respuesta/código en telemetría o usar una licencia fixture controlada.
- **Muse Pro / Lanzo Nube:** verificar branding avanzado y compartir en tienda; un Admin mantiene carga autorizada, Staff con `products` puede cargar imagen de producto, Staff con `settings_data` puede cargar logo de perfil y Staff con `settings` + `ecommerce` puede usar branding del portal; quienes carezcan de esos permisos reciben rechazo. La configuración ecommerce avanzada sigue guardándose mediante su RPC actual. No cambiar catálogo sanitario, dispensaciones, inventario, ventas ni Caja.
- **Para ambos:** verificar que una respuesta de autorización denegada da mensaje claro y que los cambios de permiso se aplican a la siguiente emisión. Las signed URLs emitidas previamente duran hasta dos horas y son bearer para el objeto exacto; ese límite existente no se puede revocar después de emitirse.

## G. Skills, documentación y herramientas

Skills utilizadas: `supabase:supabase` (leída completa), `supabase:supabase-postgres-best-practices`, `lanzo-production-safety`, `lanzo-technical-audit`, `lanzo-resource-optimization`, `vercel:deployments-cicd`, `vercel:vercel-cli` y skills de runtime/desktop del entorno. No había una skill específica de GitHub ni testing/arquitectura disponible; se usaron GitHub connector, `gh` CLI y las suites/fixtures propias del repo.

Documentación oficial consultada: Supabase Securing your API, RLS, Database Functions y Storage signed uploads; PostgreSQL 17 `ALTER DEFAULT PRIVILEGES`; Vercel deployments y CI. Fuentes: [Supabase Docs](https://supabase.com/docs), [RLS](https://supabase.com/docs/guides/database/postgres/row-level-security), [Database Functions](https://supabase.com/docs/guides/database/functions), [Securing your API](https://supabase.com/docs/guides/api/securing-your-api), [PostgreSQL 17](https://www.postgresql.org/docs/17/), [Vercel Deployments](https://vercel.com/docs/deployments).

Contratos Lanzo leídos y preservados: `ARCH-CAPABILITY-ISOLATION-01.md`, `ARCH-PRODUCT-DOMAIN-01.md`, `ARCH-POS-CASH-01.md`, ecommerce Product Share 01/02, FIN01/cloud sync v2, contratos de recuperación financiera, inventario/producto, farmacia F01/F02, shared terminal actor y migración/autoridad de actores.

Herramientas verificadas: Supabase CLI `2.79.0` (`supabase migration new --help`), PostgreSQL productivo `17.6`, Git `2.56.1`, GitHub CLI `2.46.0`, Node `24.22.3`, npm `11.19.1`, ESLint `9.39.3`, Vite `7.3.7`, Vitest `4.1.12` y Deno `2.9.9` descargado del release oficial. No hay PostgreSQL ni Docker local ni Vercel CLI. El Edge se validó con `deno check` en local y GitHub Actions. No se hizo deployment de producción.
