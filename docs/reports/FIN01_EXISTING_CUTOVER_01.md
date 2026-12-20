# FIN01-EXISTING-CUTOVER-01 — cierre técnico

## Base y dependencia

- `origin/main` verificado con `git ls-remote`: `e29dfff2a7d1699601e84301f0c442521a221995`.
- El trabajo parte de `e41c7e7af62b1e8073ff78bd2c63761dbc703723`, HEAD de PR #715.
- PR #715 continúa abierto, Draft y mergeable. Su base es `main` en `e29dfff2a7d1699601e84301f0c442521a221995`.
- Este cambio depende de la migración y la guardia de #715. No la copia ni sustituye; la migración de cutover falla cerrada si la compatibilidad por licencia o la guardia de activación no existen.

## Mecanismo

La migración `20261220090000_fin01_existing_tenant_cutover_v1.sql` agrega un camino privado para licencias con historia. No llama a `pos_fin01_set_clean_qa_protocol_v2`, cuyo requisito de licencia nueva y vacía permanece intacto.

Las funciones de administración son:

```sql
select private.pos_fin01_existing_tenant_preflight_v1('<license-uuid>'::uuid);

select private.pos_fin01_existing_tenant_cutover_v2_v1(
  '<license-uuid>'::uuid,
  <expected_generation>,
  '<authorization-reference>',
  '<fresh-snapshot-sha256>',
  '<operational-evidence-json>'::jsonb
);

select private.pos_fin01_stop_existing_tenant_v2_v1(
  '<license-uuid>'::uuid,
  <active-generation>,
  '<stop-reference>'
);
```

No hay RPC público para cambiar protocolo. Las tablas y funciones son `private`, con RLS y sin `EXECUTE` para `anon`, `authenticated` o `service_role`; las operaciones requieren una conexión administrativa de base de datos. La referencia de autorización se registra, pero la autorización de la persona propietaria se controla fuera de PostgreSQL.

El cutover toma el mismo advisory lock exclusivo por licencia que usa R5. Los escritores FIN01 toman el lock compartido antes de tocar tablas financieras. Luego bloquea la fila de licencia, protocolo y programas de cartera, compara generación esperada y vuelve a calcular el preflight bajo el lock. Un escritor que termine mientras el corte espera cambia el hash y hace que la llamada falle como `FIN01_EXISTING_CUTOVER_PREFLIGHT_STALE`; se requiere un nuevo preflight. El cambio de protocolo, generación y auditoría se confirma en una sola transacción. La compatibilidad FIN01 v2 y `loyalty_wallet_v1` se vuelve a consultar antes del commit; un fallo revierte todo.

El guard adicional se ordena después del guard R5 en las ocho tablas financieras. R5 conserva su admisión v2 existente; las ventas y operaciones Cloud que pasan por el dispatcher `pos_execute_financial_operation_v2` siguen usando los escritores internos existentes. No se agrega cálculo de recompensa al escritor v1. La guardia de #715 sigue controlando por licencia la activación de cartera. El cutover bloquea si encuentra un programa activo y exige que permanezca suspendido.

## Preflight y evidencia externa

El preflight informa identidad/estado de licencia, protocolo/generación, funciones y ACL FIN01 v2, los ocho guards R5, compatibilidad efectiva de cartera, todos los dispositivos, turnos/estaciones abiertos, operaciones FIN01 e idempotencias, estados, recibos y hashes de manifiestos. Bloquea operaciones no terminadas, recibos sin resultado recuperable, identidad original incompleta, guards/funciones ausentes y programa activo.

PostgreSQL no puede observar IndexedDB, outbox o intents guardados en dispositivos desconectados. El procedimiento exige evidencia reciente (máximo 15 minutos) para frontend/backend, versión de contrato, cada dispositivo, cada turno abierto, compatibilidad de lectores/escritores Cloud, cero intents locales pendientes y prueba de recuperación de recibos. Cada dispositivo se identifica por su UUID y SHA-256 de fingerprint; solo se permite `V2_COMPATIBLE` o `REVOKED` con dispositivo inactivo. Cada turno debe coincidir con la identidad de sesión, actor, dispositivo y estación que informa el servidor.

La evidencia externa debe incluir:

- Despliegues y commits de frontend/backend con FIN01 contrato 2.
- Una entrada por cada dispositivo registrado con build/versión, `local_outbox_pending=0`, `unresolved_financial_intents=0` y hash del manifiesto revisado.
- Una entrada por cada turno abierto con actor y estación originales, `quiesced=true` y cero intents locales.
- Confirmación de lectores/escritores Cloud compatibles y de recuperación probada con clave/hash originales.

La precondición `verified_at` se limita a los 15 minutos anteriores y 30 segundos futuros. El procedimiento vuelve a comparar dispositivos/turnos en servidor con esa evidencia. El contenido del outbox y la afirmación de compatibilidad de cada build siguen siendo una atestación operativa del responsable del cambio, no una medición que PostgreSQL pueda verificar.

## Fallos y recuperación

- **Fallo antes de commit:** la transacción revierte protocolo, generación, testigo y auditoría; FIN01 v1 sigue vigente. El lock se libera al terminar la transacción.
- **Respuesta perdida después del commit:** repetir con la misma licencia, generación, referencia, snapshot y evidencia devuelve `ALREADY_APPLIED`. Una combinación distinta se rechaza.
- **Cliente antiguo que intenta escribir:** el entrypoint v1 falla por protocolo R5; el guard de tablas también exige admisión v2. No se transforma el intento a otra clave.
- **Cliente actualizado que recupera recibo v1:** `pos_get_financial_operation_receipt_v2` busca con la clave y hash originales y conserva la comprobación de actor/dispositivo original. No se reescriben recibos ni operaciones.
- **Venta incierta o conexión interrumpida:** usar el intento local original, su clave idempotente y hash para recuperar el recibo antes de crear otro intento. Un intento local no conciliado bloquea el cutover.
- **Dos estaciones durante el corte:** el lock exclusivo espera transacciones que ya tomaron el lock compartido. Si completan una operación, el preflight capturado queda obsoleto y el corte aborta; tras el nuevo preflight se puede reintentar. Las escrituras que comiencen después de FIN01 v2 deben entrar por v2.
- **Detener FIN01 v2:** `pos_fin01_stop_existing_tenant_v2_v1` deja el protocolo en 1 con `activated_at` conservado, incrementa generación y registra `RECOVERY_ONLY`. Se permiten lecturas de recibos v2; se rechazan escrituras v1 y v2.
- **Reversión completa a escritura v1:** no está soportada. No debe confundirse `RECOVERY_ONLY` con rollback. Reanudar escrituras exigiría otro mecanismo/versionado y autorización independiente.

Los dispositivos no se pueden borrar, trasladar ni cambiar de fingerprint/rol durante el cutover activo o en recuperación. Una baja/revocación y toda reactivación posterior necesitan el flujo administrativo con la evidencia del dispositivo revisado. Ninguna operación financiera histórica se modifica.

## Pruebas focalizadas

- `node --test scripts/supabase/fin01-existing-cutover-contract.node-test.mjs`: 5/5 contratos estáticos.
- `scripts/supabase/run-fin01-existing-cutover-postgres.mjs --isolated-fixture`, PostgreSQL 17.12 nativo en loopback y base desechable: `FIN01_EXISTING_CUTOVER_CONCURRENCY_PASS` y `FIN01_EXISTING_CUTOVER_POSTGRES_PASS`. Cubre historial v1, dos dispositivos/turnos, bloqueos de preflight, generación stale, intents locales, programa activo, cutover único/replay, writes v1/v2, idempotencia, recuperación de recibo, detención, aislamiento, integridad de dispositivo y carrera entre lock de estación y corte.
- Fixture local del dispatcher R5: venta v2 real `sale.credit`, replay sin duplicado, recibo v1 histórico recuperado, v1 write denegado y lectura tras `RECOVERY_ONLY`; los turnos permanecen abiertos. El entorno PR338 local usa una función de compatibilidad wallet simulada, porque ese fixture no carga #715. La prueba aislada anterior sí ejecuta la migración real de activación de #715; no se afirma una prueba wallet productiva ni se activó cartera.
- `git diff --check`: limpio.

No se usó Docker ni Supabase productivo. No se insertaron ventas, canjes, cancelaciones o movimientos en datos productivos, no se cambió el protocolo de MUSE, no se activó el monedero y no se cerró ni adoptó ningún turno.

## Aplicación posterior y límite de licencia

La secuencia futura es: revisar/mergear PR #715 primero, desplegar su gate y capacidades wallet; revisar y desplegar después esta migración; comprobar que la migración está aplicada; ejecutar un preflight fresco para la licencia exacta; pausar/quiescer todas sus estaciones, conciliar los outboxes e intents locales y presentar evidencia; finalmente, con autorización separada, invocar el cutover privado con el UUID, generación, snapshot hash, referencia de autorización y evidencia de esa misma revisión.

Para MUSE, el UUID referido es `d895ff43-a888-45e4-976b-31f3e9d6a04c`. Los conteos conocidos de dispositivos y turnos no se revalidaron en producción durante este trabajo; deben acreditarse en el preflight de aplicación. La transición tiene alcance de toda esa licencia: cualquier dispositivo antiguo que no se actualice o revoque no podrá escribir. No afecta otras licencias.

La acción que necesita autorización productiva posterior es exactamente la llamada a `private.pos_fin01_existing_tenant_cutover_v2_v1` para ese UUID y el `expected_generation`/`snapshot_sha256` de un preflight fresco, junto con el identificador de autorización del propietario y la evidencia operativa completa. Este trabajo deja el código revisable; no aplica la migración en producción ni ejecuta esa llamada.
