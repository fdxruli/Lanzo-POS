# LOY-PILOT-BOOTSTRAP-02 — Corrección focalizada de PR #729

**Repositorio:** `fdxruli/Lanzo-POS`  
**PR:** [#729](https://github.com/fdxruli/Lanzo-POS/pull/729), rama `feat/loy-pilot-bootstrap-01`  
**BASE comprobada:** `06c53617a0f5a90da9ef1f74f01918e148129215`  
**HEAD comprobado antes de esta intervención:** `d606fbaaa13a0a89825b698b509cec3ff54493c3`  
**HEAD auditado indicado en el contexto:** `d606fbaa13a0a89825b698b509cec3ff54493c3`  
**HEAD con código probado en PostgreSQL CI:** `5c2f71dae6cb0e856e4ae55ae4426c1d6af6e362`  
**Paquete:** `loy_qa_farmacia_pro_729`  
**Migración:** `20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql`  
**SHA-256 fijado:** `739caad6a6f325f42e5c861f5b383c0d60a3b7fb3e69730ca93ffcd44a059be5`  
**Proyecto fijado por el workflow:** `odlrhijtfyavryeqivaa`

La BASE de GitHub coincide con la evidencia. GitHub y el checkout coinciden en el HEAD comprobado; el HEAD escrito en el contexto difiere por una `a` en el prefijo. La revisión y los cambios de esta corrección se realizan sobre el HEAD real de PR #729.

## A. Código y paquete de instalación

Archivos añadidos o modificados en esta corrección:

- `.github/workflows/supabase-production-migrations.yml`: opción exclusiva `loy_qa_farmacia_pro_729`, gate exacto de versión, verificación previa, prueba DRY_RUN separada, APPLY condicionado, verificación posterior y limpieza temporal.
- `.github/workflows/financial-checkout-recovery-acceptance.yml`: prueba dinámica en PostgreSQL 17 del servicio desechable existente y publicación del JSON de evidencia de CI.
- `scripts/supabase/loy-qa-farmacia-pro-729-overlay.mjs`: overlay de historial privado, estados `pending`, `already_applied_verified` y `uncertain`.
- `scripts/supabase/loy-qa-farmacia-pro-729-overlay.test.mjs`: pruebas negativas y de DRY_RUN/APPLY.
- `scripts/supabase/loy-qa-farmacia-pro-729-catalog-probe.sql`: evidencia de dependencias, estado de objetos, propiedad, RLS, ACL e inactividad.
- `scripts/supabase/loy-qa-farmacia-pro-729-postgres.mjs`: laboratorio transaccional sobre el clon PostgreSQL desechable.
- Este informe.

La migración no se modifica. El paquete admite únicamente `20261223014707`, compara los bytes candidatos con el SHA-256 fijado y no usa el directorio normal de migraciones del repositorio como overlay. Recupera el historial instalado mediante `supabase migration fetch --linked`, preserva nombres y bytes históricos y agrega solo el archivo candidato cuando el catálogo y el ledger prueban que está pendiente. La versión exclusiva de Preview `20261008180000` queda rechazada si aparece en Production.

El paquete no escribe, repara ni reconstruye `supabase_migrations.schema_migrations`, no reejecuta historia y no aplica migraciones adicionales. La clasificación `uncertain` termina antes de SQL. `already_applied_verified` verifica el ledger, el SQL recuperado, los objetos privados y el estado inerte, y omite `db push`.

El DRY_RUN comprueba el SHA actual completo de `main`, el proyecto fijo, la versión única y el conjunto exacto que la CLI propone. Escribe una prueba identificada por run ID, SHA, versión, contenido y fingerprint del baseline. APPLY exige una ejecución DRY_RUN distinta, exitosa, en `main`, con el mismo SHA y baseline; vuelve a comprobar el catálogo y el dry run exacto antes de ejecutar una sola migración. Tras APPLY comprueba ledger, SQL recuperado, propietario `postgres`, RLS, ACL y ausencia de efectos de aprovisionamiento. Los archivos privados, snapshots, logs de fetch y metadatos locales se eliminan al finalizar el job.

### DRY_RUN exacto, una vez fusionado el PR

En GitHub Actions, ejecutar `Canonical Supabase Production Migrations` desde la referencia `main` con estos valores:

| Entrada | Valor |
| --- | --- |
| `release_package` | `loy_qa_farmacia_pro_729` |
| `mode` | `DRY_RUN` |
| `expected_git_sha` | SHA completo de `main` obtenido inmediatamente antes con `git ls-remote origin refs/heads/main` |
| `expected_versions` | `20261223014707` |
| `apply_confirmation` | vacío |
| `dry_run_run_id` | vacío |

El run debe acabar en estado `pending` y demostrar exactamente `20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql`. El preflight solo lee el historial/catálogo productivo y `supabase db push --dry-run`; no instala la migración ni crea licencia, período, invitación o dispositivo.

### Condiciones de un APPLY posterior

APPLY requiere autorización separada para instalar esta migración y la aprobación del ambiente `production`. Debe ejecutarse después de fusionar el PR, desde `main`, con el SHA completo actual de `main`, `release_package=loy_qa_farmacia_pro_729`, `mode=APPLY`, `expected_versions=20261223014707`, `apply_confirmation=APPLY 20261223014707` y el ID de un DRY_RUN exitoso y separado. El workflow exige coincidencia de run, SHA, proyecto, paquete, versión, contenido, fingerprint y baseline. Si el estado es incierto, cambió el ledger o el conjunto seco incluye otra migración, se detiene antes de aplicar.

La instalación solo crea el procedimiento privado. **No aprovisiona una licencia.** La ejecución posterior de `private.pos_loy_qa_provision_farmacia_pro_v1` es una tercera acción con autorización del propietario y referencia administrativa externa, después de que la migración esté instalada.

### Aprovisionamiento separado de la licencia

Solo después de que la migración esté instalada y con aprobación del propietario para el nombre QA, el período `admin_grant` de un mes y una referencia externa real, un operador `postgres` ejecutará esta llamada en autocommit:

```sql
select private.pos_loy_qa_provision_farmacia_pro_v1(
  'LOY-PILOT-BOOTSTRAP-01',
  '<nombre QA aprobado>',
  '<referencia externa de autorización>'
);
```

El resultado esperado es una sola licencia activa `pro_monthly` / `subscription`, Farmacia, cinco dispositivos permitidos, período vigente, precio de licencia nulo, FIN01 protocolo 2/generación 2, entitlement y compatibilidad `READY`, sin pago, ventas, propietarios, dispositivos ni Loyalty. Después del commit se valida la fila del folio, el período, perfil, eventos, estado FIN01, entitlement y conteos vacíos mediante consultas de solo lectura. No se conserva la clave retornada en logs o informes.

Si la respuesta se pierde, primero se consulta `private.loy_qa_farmacia_provision_v1` por el folio fijo; repetir exactamente los mismos tres parámetros devuelve la licencia existente sin activarla otra vez. Nombre o referencia diferentes se rechazan. No se cambia el folio ni se crea otra licencia para resolver incertidumbre.

La verificación posterior puede ejecutarse sin seleccionar la clave de licencia:

```sql
select q.request_folio, q.license_id, l.status, l.license_type, p.code as plan_code,
       l.max_devices, l.price, l.expires_at, lp.period_type, lp.status as period_status,
       lp.starts_at, lp.ends_at, bp.business_type, f.protocol, f.generation,
       e.is_entitled,
       private.pos_loyalty_license_eligible_v1(l.id) as loyalty_eligible,
       private.pos_loyalty_fin01_compatibility_v1(l.id) as fin01_wallet_compatibility,
       (select count(*) from public.license_admin_users u
         where u.license_id=l.id and u.is_owner) as owner_count,
       (select count(*) from public.license_devices d where d.license_id=l.id) as device_count,
       (select count(*) from public.pos_customers c where c.license_id=l.id) as customer_count,
       (select count(*) from public.pos_sales s where s.license_id=l.id) as sale_count,
       (select count(*) from public.pos_sale_payments p2 where p2.license_id=l.id) as payment_count,
       (select count(*) from public.pos_cash_sessions c where c.license_id=l.id) as cash_session_count,
       (select count(*) from public.pos_cash_movements c where c.license_id=l.id) as cash_movement_count,
       (select count(*) from public.pos_financial_operations x where x.license_id=l.id) as financial_operation_count,
       (select count(*) from public.pos_idempotency_keys x where x.license_id=l.id) as idempotency_count,
       (select count(*) from private.license_onboarding_invitations x where x.license_id=l.id) as invitation_count,
       (select count(*) from private.pos_loyalty_programs x where x.license_id=l.id) as loyalty_program_count,
       (select count(*) from private.pos_loyalty_accounts x where x.license_id=l.id) as loyalty_account_count,
       (select count(*) from private.pos_loyalty_entries x where x.license_id=l.id) as loyalty_entry_count
  from private.loy_qa_farmacia_provision_v1 q
  join public.licenses l on l.id=q.license_id
  join public.plans p on p.id=l.plan_id
  join public.license_periods lp on lp.license_id=l.id and lp.status='active'
  join public.business_profiles bp on bp.license_id=l.id
  join private.pos_fin01_qa_pilots_v2 f on f.license_id=l.id
  cross join lateral private.license_entitlement_state_v1(l.id) e
 where q.request_folio='LOY-PILOT-BOOTSTRAP-01';
```

La invitación se emite solo cuando el propietario esté listo mediante el mecanismo instalado `private.issue_license_onboarding_invitation(text)`: un uso, caducidad de 24 horas, inscripción del propietario y dispositivo mediante `public.admin_enroll_owner_with_invitation(...)`. No se genera ni guarda su contraseña. Muse hará la inscripción visual en una instalación/perfil de navegador sin colas financieras históricas y comprobará sesión, dispositivo y discovery.

## B. Evidencia dinámica PostgreSQL

El workflow usa el servicio existente `postgres:17.6`, clona `pr338_integrated_fixture` a `loy_qa_bootstrap_729_fixture` y exige conexión loopback a esa base exacta. El runner comprueba el hash de la migración y ejecuta el SQL real de la migración candidata, del onboarding y de las dependencias canónicas pertinentes. No conecta a Supabase Production.

La prueba cubre:

- **B01:** instalación inerte; tabla y función privadas, propietarios, RLS y ACL; sin licencia, período ni invitación generados por la migración.
- **B02–B03:** invocación real que crea una sola licencia PRO `subscription` activa, perfil `farmacia`, límite de cinco dispositivos, `admin_grant` por un mes calendario, precio nulo, sin pago/ingreso, entitlement y elegibilidad válidos, FIN01 protocolo 2/generación 2, compatibilidad `READY` y estado inicial vacío.
- **B04–B05:** replay idéntico y dos sesiones PostgreSQL concurrentes reales; espera comprobada sobre el advisory lock y una sola identidad. Nombre o referencia cambiados y folio distinto se rechazan.
- **B06:** roles `anon`, `authenticated` y `service_role`, plan incompatible, dependencia faltante, licencia histórica y candidato financiero sucio son rechazados sin dejar efectos.
- **B07:** triggers de fallo controlados tras activar FIN01, al crear eventos y al insertar el registro final; cada caso comprueba rollback de licencia, FIN01, período, perfil, eventos y registro de provisión.
- **B08:** invitación real de un solo uso, inscripción de propietario sintético, registro del dispositivo mediante el RPC existente, login y discovery FIN01 v2 que anuncia `loyalty_wallet_v1`. Loyalty continúa inactivo.

El artefacto `loy-qa-farmacia-pro-729-postgres` registra solo el resultado y los conteos/assertions; no guarda claves, códigos de invitación, tokens ni contraseñas. Esto es evidencia de contratos PostgreSQL/RPC, no una prueba visual de una PWA real. Muse realizará la inscripción visual en un perfil limpio cuando exista aprovisionamiento productivo autorizado.

**Ejecución PostgreSQL focalizada:** PASS en [Financial Checkout Recovery Acceptance, run 51236101422](https://github.com/fdxruli/Lanzo-POS/actions/runs/51236101422), HEAD `5c2f71dae6cb0e856e4ae55ae4426c1d6af6e362`, job `postgres-fixture`, paso `Provision and verify LOY Farmacia Pro bootstrap on a disposable PostgreSQL clone`. El artefacto `loy-qa-farmacia-pro-729-postgres` quedó publicado con digest `sha256:86d9ba49eea25cfe92d2b7d0493855f572b7866f71f828356be1a974730f06e2`.

## C. Vigencia, retención y autorización

- El `admin_grant` QA dura un mes calendario desde el inicio de la transacción. El entitlement general puede conservar hasta siete días de gracia; la elegibilidad Loyalty exige que `expires_at` no haya vencido, por lo que la gracia no extiende la ventana Loyalty.
- Al terminar el piloto, se deja vencer o se revoca su uso mediante los controles operativos existentes. Se conservan la licencia, el período, el registro de provisión, eventos de auditoría y cualquier futuro historial financiero. Se conserva `ON DELETE RESTRICT`; no se introduce un limpiador ni una eliminación del negocio.
- `authorization_reference` registra evidencia de una aprobación externa; por sí sola no autentica ni autoriza al invocador. La función sigue limitada a `postgres`, y la llamada real queda condicionada a autorización del propietario.

## D. Siguiente QA

Punto de entrada para Muse: **`LOY-QA-FIN01-V2-PILOT-01`**. Después de la instalación y el aprovisionamiento autorizados, QA debe aprobar primero inscripción, permisos, FIN01 v2, discovery y configuración inicial de Loyalty. Las ventas y recompensas comienzan solo después de esa aprobación y de una autorización comercial independiente. No se activa el programa en esta intervención.

## E. Estado y dictamen

- No se aplicó SQL a Production, no se aprovisionó licencia, no se emitió invitación y no hubo escrituras financieras productivas.
- No se modificó la licencia histórica Muse ni se ejecutó cutover FIN01.
- La corrección está en la rama del mismo PR #729; el PR permanece abierto y sin merge. No se creó otro PR.
- Prueba local del overlay: `node --test scripts/supabase/loy-qa-farmacia-pro-729-overlay.test.mjs` — **8/8**.
- `node --check` de los scripts overlay y PostgreSQL: satisfactorio.
- Parseo YAML de ambos workflows: satisfactorio.
- SHA-256 candidato: `739caad6a6f325f42e5c861f5b383c0d60a3b7fb3e69730ca93ffcd44a059be5`.
- Run de CI `51236101422`, para HEAD `5c2f71dae6cb0e856e4ae55ae4426c1d6af6e362`: **success** en los tres jobs `postgres-fixture` (8m53s), `local-integration` y `browser-offline-acceptance`. Checks del PR consultados: todos en verde, incluidos Vercel Preview Comments y Vercel – lanzo-pos.
- Los runs fallidos `51234345189` y `51234743500` usaron credenciales de dispositivo/licencia sintéticas en una base desechable; se eliminaron sus logs de CI. El runner actual usa SQL temporal, desactiva el log de sentencias fallidas y redacta tokens/contraseñas.

**Dictamen:** `READY_FOR_MERGE`.
