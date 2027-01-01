# POS-DIRECT-RECOVERY-02 S4.1

Base 029dd73e23732a888b33bc9936d13f8c75ffb507. Candidato para revisión privada. **Bloqueados merge operativo, instalación y activación.** El backend no concede acceso de aplicación, no inscribe licencias, no anuncia capacidad y no toca históricos. La instalación sí alteraría ACL, triggers y admisión para todas las licencias. Revisar esas consecuencias antes de autorizar una ejecución remota.

## Contrato interno

La migración 20270101013000_pos_direct_authority_s41.sql es la referencia. Las líneas 2–96 contienen el modelo y las restricciones, 98–253 las guardas de fila y sentencia, 255–413 el interruptor y los comandos, 415–523 la admisión y las 19 firmas parcheadas. Los permisos efectivos y las huellas esperadas están también en scripts/supabase/s41-catalog-probe.sql.

Una raíz es un pedido **nuevo** de esta generación del servidor. La primera preparación crea la raíz, no permite adoptar un pedido local ni aporta identidad retroactiva. La frontera actual de negocio es license_id. Antes de conectar un POS se debe acreditar su correspondencia con un único negocio. Un pedido sin ese origen se mantiene protegido. Ningún componente puede deducir que dos compras sin ninguna referencia común son un mismo hecho físico.

El llamador confiable futuro persistirá un nonce UUID antes de preparar. Usará transacciones separadas READ COMMITTED. La función privada s41_command recibe el contexto habitual de cuatro credenciales, comando, nonce y JSON. No guardar credenciales ni datos de tarjeta en el JSON.

|Comando|Entrada y resultado|
|---|---|
|prepare|operation y request sin identificadores de venta, líneas ni pagos. El servidor genera raíz, intento, aliases, K, H y conserva la solicitud. Repetir idéntico nonce y cuerpo recupera la misma preparación. Únicamente tras commit se admite ejecutar o cerrar.|
|read|Recuperación por nonce y contexto acreditado. PREPARED se proyecta como UNRESOLVED con prepared=true. Una lectura no cierra ni despacha.|
|execute|Identidad exacta attempt, k, h y confirmed=true. Abre un testigo de transacción, ejecuta FIN01 v2, exige completed, recibo y venta coincidentes y confirma EXECUTED en la misma transacción.|
|close|Misma prueba explícita. Bajo exclusión comprueba que no haya propietario FIN ni venta ni idempotencia contradictoria. Decide DEFINITIVELY_NOT_EXECUTED o conserva el positivo. No emite recibo negativo comercial.|
|prepare sucesor|Además del nuevo nonce, predecessor y confirmed=true. Debe haber un cierre durable previo, misma raíz, licencia, permisos, versión de protocolo, actor, sesión, dispositivo, estación, turno y modalidad. Unicidad sobre predecessor y raíz/generación. No ejecuta el cobro.|

El booleano confirma la intención del llamador interno. No prueba consentimiento humano. S4.2 deberá separar confirmar el cierre de confirmar un nuevo cobro y conciliar efectivo, adquirente y pagos mixtos. Un error SQL, timeout, pérdida del acuse o evidencia incompleta obliga a mantener la protección y consultar. Nunca enviar execute desde recuperación. El resultado positivo se lee del payload FIN01 original incluso si luego se canceló la venta. No hay cambio visual, updater ni dependencia nueva en Free Local.

## Frontera de escritura

En el comando, protocolo compartido → cohorte compartida → licencia y plan → dispositivo, actor y sesión → estación y piloto → Caja si pendiente → nonce e intento → K → FIN01 → efectos. La sesión también puede ser tocada por el validador original. Se revalida después de esperas y se comprueba clock_timestamp antes de salir. El testigo vence también en el trigger diferido. PostgreSQL no permite prometer una comprobación de reloj en el instante físico de commit. En rutas anidadas se usan locks compartidos sin espera para evitar invertir el corte. El cambio exclusivo de cohorte no elimina la fila ni libera vetos. No se acredita ausencia universal de deadlocks.

|Ruta|Rol SQL de entrada según Nexo|Guarda y alcance|
|---|---|---|
|FIN01 v1/v2, core v2, reserve y complete|anon, authenticated y service_role en las dos públicas|s41_admit al principio, reserva verificada por s41_leaf, FIN01 mantiene su replay. Sin permiso de creación por RECOVERY_ONLY.|
|cashier, cashier_inventory y credit, nueve firmas|Los tres roles en wrappers, service_role en unlimited y legacy_r2b|Testigo XID, venta y clave interna de FIN01. Se comprueba también la clave derivada cashier_core en inventario. Incluye r2b_authorize_sale_financial_request_v1 y pos_fin01_create_credit_rate_limited_v2.|
|upsert_sale_shadow, unlimited, replicate_local_sale_v2|Tres roles, sólo servicio y anon/authenticated respectivamente|Repetición de copia acreditada con clave y venta Shadow existentes. Sin origen separable se rechaza una nueva réplica en la cohorte incluso después de apagar. Inspección y cancelación conservan validación original.|
|ecommerce_execute_pos_cloud_authority_v1|Tres roles|Se conserva el cuerpo. El testigo de ecommerce debe corresponder a XID, licencia, orden, operación, K/H y al reservar también actor y dispositivo. Continúa la validación del digest original.|
|Restaurante, split, apartado|Dispatcher FIN01|s41_settlement delimita las referencias y claves internas de cada hijo de una reserva FIN y exige el padre en servidor. Ninguna excepción a las referencias reservadas s41. La entrega de apartado usa la K externa de su reserva. El resto utiliza la K interna o la derivación del hijo.|
|Cancelación|Dispatcher FIN01|Testigo separado de reversión sobre EXECUTED y una reserva de cancelación. No permite borrar el original, sustituir su identidad ni insertar otra venta.|
|DML y mantenimiento|service_role con BYPASSRLS|La instalación retira INSERT, UPDATE, DELETE, TRIGGER y TRUNCATE en las 20 relaciones enumeradas en el bloque install. Comprueba privilegios heredados y por columna. Hay guardas de sentencia y de fila. El propietario, superusuario, replicación con triggers desactivados y quien pueda modificar esquema o membresías pertenecen al perímetro administrativo confiable.|

La evidencia crece por intento. Retener decisiones, relaciones y recibos sin TTL. Presupuestar la copia privada del request y sus datos personales. Las claves de búsqueda son indexadas. La inspección inicial del espacio reservado recorre las ventas, FIN y claves de la licencia una vez. Medir TOAST, JSON, presión de locks de sesión y latencia antes de habilitar. La búsqueda de prefijos en JSON puede bloquear texto libre coincidente.

## Reproducción y criterios

Usar el job postgres-fixture de Financial Checkout Recovery Acceptance sobre PostgreSQL 17 desechable. Tras preparar pr338_integrated_fixture crear s41_fixture como clon limpio. Con PGHOST=127.0.0.1, PGPORT y PSQL_BIN del job, ejecutar PGDATABASE=s41_fixture node scripts/supabase/s41-postgres.mjs --isolated-fixture. Requiere un clúster exclusivo de QA porque reproduce BYPASSRLS. No reutilizar un clon poblado. El runner restaura el atributo de servicio al terminar. El runner reconstruye Shadow, FAR, CAD, ecommerce, wallet y las definiciones de S4.0. Ejecutar también node --test scripts/supabase/s41-overlay.node-test.mjs.

RED heredado de S4.0 en aislamiento. Una lectura de ausencia precedió a una ejecución, v1/v2 ignoraron el cierre experimental, un wrapper creó venta fuera de FIN y REPEATABLE READ conservó el snapshot. No constituye incidente productivo.

|Prueba local PG17|Resultado y límite|
|---|---|
|Ejecución primero, cierre primero, rollback, dos cierres, dos sucesores|Se observa el PID que bloquea al contendiente antes de decidir commit/rollback. Un recibo original o un veto, un solo sucesor. Se repite descartando el primer resultado, sin simular corte físico de red.|
|Conciliación|Se compara el contenido ordenado de 17 relaciones para negativos y replays. Incluye folio, FIN, idempotencia, venta, partidas, pagos, Caja, productos, lotes, movimientos, clientes, deuda, cuentas, entradas, presupuesto y derechos. Se coteja recibo, importe y stock. No equivale a prueba de todos los asientos posibles.|
|Efectivo, tarjeta registrada, mixto, crédito, recompensa y wallet|Escritor real. Agotamiento de presupuesto sintético, ampliación por RPC, canje y reversión, lote con descuento único de dos unidades.|
|Compatibilidad|Shadow antes del corte y repetición, restaurante normal y dividido, entrega y replay de apartado pagado, servicio sin stock, ecommerce Cloud y expiración con SKIP LOCKED. Se ejercita la primitiva real de materialización de licencia, sin el envío de notificaciones ni el scheduler completo.|
|Ataques y vigencia|Invocación por roles, DML, TRUNCATE, testigo falso vía GUC, cambio de H y aliases, veto con capacidad apagada, protocolos, REPEATABLE READ y SERIALIZABLE, timeout, dispositivo inactivo, cambio de licencia y sesión vencida tras espera.|
|Pendiente|Clon integral con grants externos y triggers, DML indirecto/cascadas exhaustivos, variantes de apartados, múltiples negocios y turnos simultáneos, scheduler completo, pérdida física de conexión, latencia y procedencia de nuevas réplicas sin identidad Cloud.|

Una regresión inicial bloqueaba la entrega del apartado por esperar la clave interna. El fixture s41-layaway.sql confirmó el uso de la externa y la repetición sin duplicados. Otra regresión rechazaba el primer INSERT de inventario por su sufijo cashier_core. Los dos controles se ejecutan en el job de PostgreSQL.

Los intentos se concilian por decisión individual. La ejecución local dejó ocho positivos, cinco negativos y cuatro preparaciones protegidas por pruebas de concurrencia o cambio de contexto. Las tablas de testigos y de liquidaciones transitorias quedaron vacías. El runner muestra pares PID bloqueado/bloqueador. Las pruebas de sesión, timeout y corte observan además la espera advisory. No interpretar los PID como constantes de aceptación.

## Publicación eventual

1. No desplegar este borrador. Acreditar compatibilidad de los consumidores de servicio, tareas y roles de mantenimiento. El cambio de DML es global y los escritores intervenidos rechazan aislamientos distintos de READ COMMITTED incluso fuera de la cohorte. Falta contrastar el probe entero contra el catálogo autorizado vigente. El TSV de dependencias conserva 251 firmas aunque la síntesis previa decía 250. Se mantienen todas.
2. Sólo con autorizaciones futuras independientes, usar el workflow canónico, release_package canonical, isolated_release pos_direct_authority_s41, expected_versions 20270101013000 y el SHA revisado de main. DRY_RUN verifica las 416 versiones, el historial y catálogo, el checksum y el overlay privado. APPLY requiere el mismo candidato, el ID del DRY_RUN exitoso y la confirmación explícita. Un fallo de deriva obliga a abortar. No reparar el ledger ni repetir APPLY a ciegas.
3. Confirmar las cuatro tablas privadas, cinco funciones sin grants de aplicación, triggers, hashes posteriores y cero cohortes. No anunciar capacidad. Antes de un futuro piloto drenar sesiones, pestañas suspendidas, colas antiguas y operaciones protegidas. No incorporar licencias con productores Shadow sin procedencia separable. Probar el corte con clientes certificados y sin deuda histórica. La activación privada no forma parte del paquete.
4. Ante error posterior, congelar permisos de emisión y deshabilitar nuevos comandos mediante el interruptor privado auditado. Conservar guardas, cohorte y evidencia incluso si se retira el cliente. Recuperar por corrección hacia adelante. Una restauración de backup anterior al último veto exige detener escrituras hasta restituir todas las decisiones durables.
