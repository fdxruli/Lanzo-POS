# LOY-PILOT-BOOTSTRAP-01 — Informe consolidado

**Dictamen:** `READY_FOR_AUTHORIZED_QA_PROVISIONING`

**Repositorio:** `fdxruli/Lanzo-POS`

**BASE:** `06c53617a0f5a90da9ef1f74f01918e148129215`

**HEAD:** commit final de la rama de PR, identificado en la entrega.

**Production:** `odlrhijtfyavryeqivaa`, PostgreSQL 17.6.
**Alcance:** instalar y revisar el mecanismo; no aprovisionar la licencia.

## A. Código y procedimiento

La migración [`20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql`](../../supabase/migrations/20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql) instala una tabla privada de idempotencia/auditoría y una sola función administrativa:

```sql
private.pos_loy_qa_provision_farmacia_pro_v1(text, text, text)
```

La función acepta únicamente el folio fijo `LOY-PILOT-BOOTSTRAP-01`. No recibe un `license_id`; inserta una identidad nueva y no puede convertir licencias existentes. Requiere `current_user = 'postgres'`, es `SECURITY INVOKER`, fija `search_path` vacío y tiene `EXECUTE` solo para `postgres`. La tabla privada tiene RLS y no concede acceso a `PUBLIC`, `anon`, `authenticated` ni `service_role`. La migración falla si faltan FIN01 v2, onboarding, elegibilidad Farmacia Pro o la capacidad de wallet FIN01.

En una única llamada de PostgreSQL, el procedimiento:

1. Serializa y comprueba el folio. Un folio usado por otro procedimiento o evento se rechaza.
2. Comprueba el plan PRO activo, sus funciones de nube y el límite esperado de cinco dispositivos.
3. Inserta una licencia nueva `subscription` activa con vencimiento a un mes calendario.
4. **Inmediatamente después del `INSERT` de la licencia**, llama a `private.pos_fin01_set_clean_qa_protocol_v2(id, 2, 1, referencia)`. El trigger FIN01 ya registró protocolo 1/generación 1 con el xid de esta transacción. La función existente comprueba identidad recién insertada, generación inicial y ausencia de dispositivos e historial financiero; la activación deja protocolo 2/generación 2. Cualquier error revierte la llamada completa.
5. Crea el período administrativo y el perfil `farmacia`, deja el precio de la licencia en `NULL` para no reflejar un cobro, escribe los eventos de auditoría y comprueba entitlement, elegibilidad y compatibilidad efectiva `READY` de FIN01/wallet.
6. Verifica propietarios, dispositivos, clientes, ventas, pagos, Caja, inventario, operaciones, claves idempotentes, autorizaciones históricas, invitaciones y filas Loyalty en cero. No activa ni crea el programa Loyalty.

La protección contra respuesta perdida usa lock transaccional por folio y un registro único. Repetir la misma llamada con iguales folio, nombre y referencia devuelve la licencia ya creada y su protocolo actual, sin volver a llamar la activación. Reutilizar el folio con otros datos falla. Una licencia anterior encontrada por folio también falla; no se elimina ni se convierte.

### Archivos preparados

- Migración administrativa focalizada: `supabase/migrations/20261223014707_loy_qa_farmacia_pro_fin01_v2_v1.sql`.
- Prueba contractual estática: `scripts/supabase/loy-qa-farmacia-pro-fin01-v2-provision-contract.node-test.mjs`.
- Este informe: `docs/reports/LOY-PILOT-BOOTSTRAP-01.md`.

### Pruebas

- `node --test scripts/supabase/loy-qa-farmacia-pro-fin01-v2-provision-contract.node-test.mjs`: prueba focal de folio/replay, orden de nacimiento y activación, ACL, invariantes vacíos y primer acceso.
- `git diff --check`.
- Inspección de catálogos y contratos en Production mediante `SELECT` de solo lectura.
- No se aplicó la migración ni se ejecutó el procedimiento, y no se usaron transacciones sintéticas en Production. No hay `psql`, Supabase CLI ni PostgreSQL aislado disponible en el entorno; por eso no se declara prueba dinámica del procedimiento.

## B. Contrato comercial comprobado

La lectura de `public.plans` en Production mostró el plan activo:

| Campo | Contrato observado | Aplicación en el piloto |
| --- | --- | --- |
| Plan | `pro_monthly`, “Lanzo Nube” | `licenses.plan_id` apunta al plan activo |
| Tipo | PRO requiere `license_type='subscription'` para elegibilidad Loyalty | `subscription`, con fuente del período identificada como grant QA |
| Precio de catálogo | 129 MXN | Informativo; el grant no registra precio ni ingreso |
| Dispositivos | 5 | Se copia el límite del plan y se verifica antes de retornar |
| Nube | `cloud_pos_sync`, `cloud_sales_sync_base`, `cloud_sales_cashier`, `cloud_cash_sync` activos | Exigidos por la provisión y por la elegibilidad Loyalty |
| Categoría | `farmacia` está en `public.business_category` | Un perfil con `ARRAY['farmacia']` |
| Vigencia propuesta | Un mes calendario desde la llamada autorizada | `license_periods.ends_at` y `licenses.expires_at` iguales |

`admin_grant` está admitido por la restricción productiva de `license_periods.period_type`. La consulta agregada encontró un período PRO `admin_grant` ya vencido, además de períodos `pro_paid` de licencias pagadas. `private.license_entitlement_state_v1` determina vigencia por estado activo y `licenses.expires_at`; no interpreta el período como pago. `private.pos_loyalty_license_eligible_v1` comprueba tipo `subscription`, plan PRO, vencimiento vigente, categoría Farmacia y las cuatro capacidades Cloud. Por tanto, el período propuesto es un **grant administrativo QA sin cobro**, sujeto a autorización real del propietario; no se usa `pro_paid`, no se crea pago y no se registra ingreso. La renovación comercial pagada conserva su ruta `pro_paid`.

El catálogo productivo confirmó que `public.pos_fin01_sync_contract_v1` publica `loyalty_wallet_v1`; está instalado el gate productivo `loyalty_fin01_v2_activation_gate` (versión `20261220140205`). Después de activar FIN01 v2, `private.pos_loyalty_fin01_compatibility_v1` comprueba el protocolo, la capacidad anunciada y los hooks de autorización/resultado del wallet. El procedimiento requiere resultado `READY` y elegibilidad de la licencia. Los valores definitivos de la política Loyalty siguen pendientes de autorización y configuración posterior.

La invitación existente también está instalada. `private.issue_license_onboarding_invitation(text)` es `postgres` solamente y crea un código de un solo uso de **64 caracteres hexadecimales**, válido **24 horas**; guarda el hash. La inscripción existente `public.admin_enroll_owner_with_invitation(...)` valida entitlement y código y registra al propietario, dispositivo y sesión desde el cliente. El procedimiento nuevo no emite invitación.

No se usó `public.admin_create_license`: la definición productiva conserva el secreto administrativo heredado y no aporta el período PRO requerido. Tampoco se usó `admin_change_license_plan`, que es un cambio de plan y no el alta de una identidad limpia.

## C. Ejecución autorizada

La migración debe pasar revisión y desplegarse por el proceso normal antes de usar la función. La operación real necesita una autorización separada del propietario que cubra el folio, el nombre comercial QA y el grant administrativo de un mes. El valor de autorización debe corresponder a un registro externo real; PostgreSQL lo guarda y lo transmite al gate FIN01, pero no puede validar una aprobación que reside fuera de la base.

Con esa autorización y una conexión administrativa `postgres`, el operador ejecutaría una sola llamada en autocommit, sin envolverla en un `BEGIN` manual:

```sql
select private.pos_loy_qa_provision_farmacia_pro_v1(
  'LOY-PILOT-BOOTSTRAP-01',
  '<nombre comercial aprobado>',
  '<referencia real de autorización>'
);
```

La respuesta exitosa incluye la clave de licencia. Tratarla como dato sensible: no guardarla en commits, informes, logs ni capturas. Si se pierde la respuesta, repetir la misma llamada con los mismos parámetros; el folio retorna la identidad existente y no activa FIN01 de nuevo. No generar un folio distinto para resolver incertidumbre.

Después del commit, el operador revisaría el resultado con una consulta de solo lectura, sin recuperar la clave:

```sql
select q.request_folio, q.license_id, l.status, l.license_type,
       p.code as plan_code, l.max_devices, l.price, l.expires_at,
       lp.period_type, lp.status as period_status, lp.starts_at, lp.ends_at,
       bp.business_type, f.protocol, f.generation,
       e.is_entitled,
       private.pos_loyalty_license_eligible_v1(l.id) as loyalty_eligible,
       private.pos_loyalty_fin01_compatibility_v1(l.id) as fin01_wallet_compatibility,
       (select count(*) from public.license_admin_users u
         where u.license_id = l.id and u.is_owner is true) as owner_count,
       (select count(*) from public.license_devices d where d.license_id = l.id) as device_count,
       (select count(*) from public.pos_customers c where c.license_id = l.id) as customer_count,
       (select count(*) from public.pos_sales s where s.license_id = l.id) as sale_count,
       (select count(*) from public.pos_financial_operations x where x.license_id = l.id) as financial_operation_count,
       (select count(*) from public.pos_idempotency_keys x where x.license_id = l.id) as idempotency_count,
       (select count(*) from private.pos_loyalty_programs x where x.license_id = l.id) as loyalty_program_count,
       (select count(*) from private.pos_loyalty_accounts x where x.license_id = l.id) as loyalty_account_count,
       (select count(*) from private.pos_loyalty_entries x where x.license_id = l.id) as loyalty_entry_count,
       (select count(*) from private.license_onboarding_invitations x where x.license_id = l.id) as invitation_count
  from private.loy_qa_farmacia_provision_v1 q
  join public.licenses l on l.id = q.license_id
  join public.plans p on p.id = l.plan_id
  join public.license_periods lp on lp.license_id = l.id and lp.status = 'active'
  join public.business_profiles bp on bp.license_id = l.id
  join private.pos_fin01_qa_pilots_v2 f on f.license_id = l.id
  cross join lateral private.license_entitlement_state_v1(l.id) e
 where q.request_folio = 'LOY-PILOT-BOOTSTRAP-01';
```

Se espera una licencia activa/elegible, plan PRO, período `admin_grant` vigente, categoría `farmacia`, protocolo 2/generación 2, compatibilidad `READY`, `price` nulo y todos los conteos iniciales en cero.

Solo cuando el propietario esté listo para inscribirse se emitiría la invitación mediante `private.issue_license_onboarding_invitation(license_key)` con `postgres`. Entregar el código por canal confiable; no repetir la emisión por una respuesta perdida hasta verificar si ya existe propietario o invitación. El propietario crea personalmente su usuario y contraseña y completa la primera inscripción en LANZO-POS en línea. La PWA registra la huella real del dispositivo y llama al mecanismo existente; no se crea una huella ni un usuario ficticio desde SQL.

La instalación/perfil de QA debe comenzar sin colas financieras históricas. No borrar datos locales de otro negocio. Tras inscripción se confirma un propietario y un dispositivo activo, entitlement/plan/permisos y sesión; el dispositivo debe hacer discovery real y recibir FIN01 v2 junto con `loyalty_wallet_v1`. La licencia sigue con protocolo 2/generación 2 y Loyalty inactivo.

## D. Siguiente QA

Punto de entrada para Muse: **`LOY-QA-FIN01-V2-PILOT-01`**.

Orden de aceptación del QA: inscripción y permisos del propietario; compatibilidad FIN01 v2 del dispositivo real y capacidades Cloud; lectura de la política Loyalty inicial y revisión de tramos, vigencia, presupuesto, recompensa máxima, canje máximo y exclusiones; confirmación de que el programa continúa inactivo. Los valores comerciales requieren autorización independiente. Ventas, acumulación y canje comienzan solo después de aprobar esos controles.

## E. Dictamen

`READY_FOR_AUTHORIZED_QA_PROVISIONING`

La referencia de autorización, el nombre comercial y la aprobación específica del período de un mes los debe aportar el propietario antes de la llamada. No se ejecutó ningún cambio productivo ni se modificó la licencia histórica Muse `d895ff43-a888-45e4-976b-31f3e9d6a04c`.
