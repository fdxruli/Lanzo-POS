# POS-DIRECT-RECOVERY-02 S4.1

Base 029dd73e23732a888b33bc9936d13f8c75ffb507. Candidato para revisión privada. **Bloqueados merge operativo, instalación y activación.** El backend no concede acceso de aplicación, no inscribe licencias, no anuncia capacidad y no toca históricos. La instalación sí alteraría ACL, triggers y admisión para todas las licencias. Revisar esas consecuencias antes de autorizar una ejecución remota.

## Contrato interno

La migración `20270101013000_pos_direct_authority_s41.sql` es la referencia para el modelo, las guardas de fila, la admisión, los comandos y las firmas parcheadas. Los permisos efectivos y las huellas esperadas están también en `scripts/supabase/s41-catalog-probe.sql`.

Una raíz es un pedido **nuevo** de esta generación del servidor. La primera preparación crea la raíz, no permite adoptar un pedido local ni aporta identidad retroactiva. La frontera actual de negocio es license_id. Antes de conectar un POS se debe acreditar su correspondencia con un único negocio. Un pedido sin ese origen se mantiene protegido. Ningún componente puede deducir que dos compras sin ninguna referencia común son un mismo hecho físico.

El llamador confiable futuro persistirá un nonce UUID antes de preparar. Usará transacciones separadas READ COMMITTED. La función privada s41_command recibe el contexto habitual de cuatro credenciales, comando, nonce y JSON. No guardar credenciales ni datos de tarjeta en el JSON.

|Comando|Entrada y resultado|
|---|---|
|prepare|order_id UUID, operation y request sin identificadores de venta, líneas ni pagos. El servidor genera raíz, intento, aliases, K, H y conserva la solicitud. Repetir idéntico nonce y cuerpo recupera la misma preparación. Únicamente tras commit se admite ejecutar o cerrar.|
|read|Recuperación por nonce, intento o pedido/raíz con contexto acreditado. El selector pedido/raíz sin generación solo se admite si identifica una única generación. PREPARED se proyecta como UNRESOLVED con `prepared=true`. Una lectura no cierra ni despacha.|
|execute|Identidad exacta attempt, generation, K, H y `confirmed=true`. Revalida cada referencia presente, abre un testigo de transacción, ejecuta FIN01 v2, exige completed, recibo y venta coincidentes y confirma EXECUTED en la misma transacción.|
|close|Identidad exacta attempt, generation, K, H y `confirmed=true`, recibida por nonce o por identidad recuperada con READ. Bajo exclusión comprueba que no haya propietario FIN, venta ni idempotencia contradictoria. Decide DEFINITIVELY_NOT_EXECUTED o conserva el positivo. No emite recibo negativo comercial.|
|prepare sucesor|Además del nuevo nonce, predecessor y `confirmed=true`. Exige cierre negativo comprometido, misma raíz/pedido/licencia/actor/dispositivo/operación, clave nueva y generación única. Valida la sesión, permisos, estación y turno abierto propios del sucesor. No ejecuta el cobro.|

El booleano confirma la intención del llamador interno. No prueba consentimiento humano. S4.2 deberá separar confirmar el cierre de confirmar un nuevo cobro y conciliar efectivo, adquirente y pagos mixtos. Un error SQL, timeout, pérdida del acuse o evidencia incompleta obliga a mantener la protección y consultar. Nunca enviar execute desde recuperación. El resultado positivo se lee del payload FIN01 original incluso si luego se canceló la venta. No hay cambio visual, updater ni dependencia nueva en Free Local.

## Frontera de escritura

En el comando, protocolo compartido → cohorte compartida → licencia y plan → dispositivo, actor y sesión → estación y piloto → pedido y nonce en orden determinista → intento → Caja si corresponde → K → FIN01 → efectos. La sesión también puede ser tocada por el validador original. Se revalida después de esperas y se comprueba clock_timestamp antes de salir. El testigo vence también en el trigger diferido. PostgreSQL no permite prometer una comprobación de reloj en el instante físico de commit. En rutas anidadas se usan locks compartidos sin espera para evitar invertir el corte. El cambio exclusivo de cohorte no elimina la fila ni libera vetos. No se acredita ausencia universal de deadlocks.

|Ruta|Rol SQL de entrada según Nexo|Guarda y alcance|
|---|---|---|
|FIN01 v1/v2, core v2, reserve y complete|anon, authenticated y service_role en las dos públicas|s41_admit al principio, reserva verificada por s41_leaf, FIN01 mantiene su replay. Sin permiso de creación por RECOVERY_ONLY.|
|cashier, cashier_inventory y credit, nueve firmas|Los tres roles en wrappers, service_role en unlimited y legacy_r2b|Testigo XID, venta y clave interna de FIN01. Se comprueba también la clave derivada cashier_core en inventario. Incluye r2b_authorize_sale_financial_request_v1 y pos_fin01_create_credit_rate_limited_v2.|
|upsert_sale_shadow, unlimited, replicate_local_sale_v2|Tres roles, sólo servicio y anon/authenticated respectivamente|Repetición de copia acreditada con clave y venta Shadow existentes. Sin origen separable se rechaza una nueva réplica en la cohorte incluso después de apagar. Inspección y cancelación conservan validación original.|
|ecommerce_execute_pos_cloud_authority_v1|Tres roles|Se conserva el cuerpo. El testigo de ecommerce debe corresponder a XID, licencia, orden, operación, K/H y al reservar también actor y dispositivo. Continúa la validación del digest original.|
|Restaurante, split, apartado|Dispatcher FIN01|s41_settlement delimita las referencias y claves internas de cada hijo de una reserva FIN y exige el padre en servidor. Ninguna excepción a las referencias reservadas s41. La entrega de apartado usa la K externa de su reserva. El resto utiliza la K interna o la derivación del hijo.|
|Cancelación|Dispatcher FIN01|Testigo separado de reversión sobre EXECUTED y una reserva de cancelación. No permite borrar el original, sustituir su identidad ni insertar otra venta.|
|DML y mantenimiento|service_role con BYPASSRLS|La instalación retira INSERT, UPDATE, DELETE, TRIGGER y TRUNCATE en las 20 relaciones enumeradas en el bloque install. Comprueba privilegios heredados y por columna. Hay guardas de sentencia y de fila. El propietario, superusuario, replicación con triggers desactivados y quien pueda modificar esquema o membresías pertenecen al perímetro administrativo confiable.|

La evidencia crece por intento. Retener decisiones, relaciones y recibos sin TTL. Presupuestar la copia privada del request y sus datos personales. Las claves de búsqueda son indexadas. La inspección inicial del espacio reservado recorre las ventas, FIN y claves de la licencia una vez. Medir TOAST, JSON, presión de locks de sesión y latencia antes de habilitar. Los prefijos reservados se comprueban en campos de identidad.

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

Los intentos se concilian por decisión individual. La corrida original anterior a R1 dejó ocho positivos, cinco negativos y cuatro preparaciones protegidas por pruebas de concurrencia o cambio de contexto. Las tablas de testigos y de liquidaciones transitorias quedaron vacías. El runner muestra pares PID bloqueado/bloqueador. Las pruebas de sesión, timeout y corte observan además la espera advisory. No interpretar los PID como constantes de aceptación.

## Publicación eventual

1. No desplegar este borrador. Acreditar compatibilidad de los consumidores de servicio, tareas y roles de mantenimiento. El cambio de DML es global y s41_admit exige READ COMMITTED solo tras acreditar inscripción. Falta contrastar el probe entero contra el catálogo autorizado vigente. El TSV de dependencias conserva 251 firmas aunque la síntesis previa decía 250. Se mantienen todas.
2. Sólo con autorizaciones futuras independientes, usar el workflow canónico, release_package canonical, isolated_release pos_direct_authority_s41, expected_versions 20270101013000 y el SHA revisado de main. DRY_RUN verifica las 416 versiones, el historial y catálogo, el checksum y el overlay privado. APPLY requiere el mismo candidato, el ID del DRY_RUN exitoso y la confirmación explícita. Un fallo de deriva obliga a abortar. No reparar el ledger ni repetir APPLY a ciegas.
3. Confirmar las cuatro tablas privadas, ocho funciones sin grants de aplicación, triggers, hashes posteriores y una fila por licencia con enrolled=false y enabled=false, sin intentos, testigos ni liquidaciones. No anunciar capacidad. Antes de un futuro piloto drenar sesiones, pestañas suspendidas, colas antiguas y operaciones protegidas. No incorporar licencias con productores Shadow sin procedencia separable. Probar el corte con clientes certificados y sin deuda histórica. La activación privada no forma parte del paquete.
4. Ante error posterior, congelar permisos de emisión y deshabilitar nuevos comandos mediante el interruptor privado auditado. Conservar guardas, cohorte y evidencia incluso si se retira el cliente. Recuperar por corrección hacia adelante. Una restauración de backup anterior al último veto exige detener escrituras hasta restituir todas las decisiones durables.

## R1.1 · cierre focalizado D05–D07

### Identidad de una generación y sucesión operativa

La identidad de linaje queda fijada por licencia, pedido, raíz, predecesor, número de generación, actor, dispositivo y operación. La sesión, estación y turno se acreditan de nuevo para cada generación y se guardan como su autoridad operativa propia. `s41_preserve` exige que el predecesor exista, sea del mismo pedido y licencia, conserve actor/dispositivo/operación, tenga exactamente la generación anterior y una decisión negativa ya comprometida. No compara la sesión, estación ni turno del sucesor con los valores históricos del predecesor. `s41_command` sigue validando la sesión vigente, permisos, dispositivo, estación vinculada y turno abierto del sucesor. El padre queda inmutable; una sesión renovada no cambia su FIN01, K, H ni decisión.

### Confirmación exacta y descubrimiento

`private.s41_identity_matches` contrasta cada selector que venga en el comando con una misma fila bloqueada: `order_id`, raíz, nonce, generación, intento, K y H. Un nonce conocido no desplaza un número de generación contradictorio. Una K/H contradictoria no se ignora si falta `attempt`. READ puede descubrir una fila por nonce, intento o pedido/raíz; por pedido/raíz sin generación solo responde si existe exactamente una fila. Cuando el nonce se perdió, READ devuelve la identidad durable y su nonce canónico. CLOSE y EXECUTE exigen `attempt`, `generation`, K, H y confirmación; CLOSE puede recibir nonce o la identidad completa devuelta por READ. Un pedido con más de una generación nunca elige la última por omisión. Las validaciones se repiten después de los locks de pedido/nonce y después de esperar FIN01, antes de cualquier decisión o despacho.

La preparación conserva deduplicación segura por pedido/generación: una repetición con otro nonce y el mismo cuerpo no crea otra raíz ni otro sucesor y devuelve la identidad canónica existente. El consumidor futuro debe persistir el nonce antes del primer envío y usar la identidad devuelta después de una respuesta perdida. Sin esa persistencia, READ por pedido con varias generaciones es ambiguo de forma intencional; backend no adivina qué generación quería confirmar.

### RED observado en el HEAD R1 y GREEN en R1.1

Sobre el HEAD R1 `3ec36bc1640bd051552454d3feee4a7d4a075506`, el fixture PostgreSQL 17.12 con la migración original reprodujo:

- Después de cerrar la sesión A, renovar a la sesión B y abrir otro turno mediante `cash.open`, preparar un sucesor válido terminaba en `S41_INVALID_LINEAGE`: el trigger exigía igualdad histórica de sesión/turno.
- CLOSE con nonce e intento correctos, pero generación contradictoria, respondía `DEFINITIVELY_NOT_EXECUTED`.
- CLOSE sin `attempt`, con pedido/generación y K/H contradictorias, también respondía `DEFINITIVELY_NOT_EXECUTED`.
- Con generaciones 1 y 2 presentes, CLOSE por pedido sin generación seleccionaba y cerraba implícitamente la generación 2.

En el candidato R1.1 los tres conflictos de identidad quedan en `UNRESOLVED`, no cambian la decisión durable, no agregan generaciones y dejan los libros iguales. READ por pedido devuelve la fila exacta con una sola generación y es `UNRESOLVED` cuando hay varias. READ con identidad completa y CLOSE con la identidad recuperada son idempotentes. Una carrera entre el cierre exacto de la generación 1 y la creación de su sucesora se serializa por el lock de pedido. La confirmación de generación 1 con un número de generación 2 no puede cerrar ni ejecutar la segunda fila.

El recorrido positivo/negativo completo utiliza el FIN01 real: intento preparado en sesión/turno A, cierre de Caja mediante `cash.close`, READ y CLOSE desde sesión renovada del mismo actor/dispositivo, apertura de un turno B mediante `cash.open`, y dos solicitudes concurrentes de sucesor con una sola fila de generación 2. Después de recuperar la respuesta perdida con READ se ejecutó solo el sucesor. Conciliación del fixture: un FIN01 completado, venta, partida, pago de 100, recibo original, folio, movimiento de Caja, movimiento de inventario y recompensa `earn` de 3 para el sucesor. Para el predecesor: cero FIN01, ventas, partidas, pagos, folios, Caja, inventario, crédito, cancelaciones, monedero o recompensa; la ejecución tardía devuelve el veto negativo. El reinicio de una sesión o turno no reactiva el padre.

### Carrera de inscripción

El runner crea clones PostgreSQL separados del mismo fixture inicial y usa conexiones independientes con una barrera de commit. Un escritor V2 real toma la admisión compartida antes de la inscripción; `pg_blocking_pids` observa al `s41_switch` esperar el lock de protocolo y el escritor confirma antes de la frontera. En otros clones, una transacción RC activa o un snapshot RR abierto antes del corte intenta escribir después de que la inscripción gana: RC se rechaza en `s41_admit` con `S41_PROVENANCE_REQUIRED`; RR se aborta al intentar bloquear la versión vieja de la fila de cohorte (`could not serialize access due to concurrent update`). En ambos casos hay cero venta y cero FIN01 posteriores al corte. No se debilitó el fence; el switch continúa limitado a READ COMMITTED y adquiere protocolo → S4 → fila de cohorte.

La prueba acredita las rutas FIN01 y la semántica real de la fila de cohorte en los dos aislamientos. No reemplaza la prueba de cada job/Edge Function o DML externo del catálogo productivo; la frontera autoritativa para S4.1 sigue siendo el probe y el cutover del workflow canónico.

## R1.2 · instalación y validación

Sobre 08746300 el probe sin tablas produjo 42P01 y PREPARE creó intentos con generación nula o cadena "1" cuyo replay devolvió UNRESOLVED. Ahora solo se infiere la generación omitida (1 o padre + 1). Si se incluye se exige entero JSON positivo representado sin decimales dentro de int4, coherente con el linaje. Conservar el mismo cuerpo al repetir, incluso la presencia de generación, porque participa en la huella. El runner compara el conjunto completo de intentos y los libros, reutiliza el nonce rechazado y comprueba ambos tipos de generación y el replay con otro nonce.

El trigger de altas se instala antes de poblar la cohorte para cubrir altas concurrentes. La instalación verifica cobertura dentro de la transacción. El probe usa to_regclass y solo resuelve la consulta fija de estado inicial después de instalar. Devuelve un indicador agregado, sin datos de negocio. Es exclusivo de publicación inicial. Una instalación con uso posterior debe fallar esa comprobación y nunca limpiarse para repetirla.

El overlay exige simultáneamente historial y SQL exactos, writers_ok (incluido discovery pos_fin01_sync_contract_v1 sin cambios) y authority_ok. Antes exige ausencia de objetos S4. Después exige cuatro tablas privadas, ocho funciones con huellas de prosrc, propietario postgres, configuración y ACL sin ejecución de aplicación, y 50 triggers previstos (43 sobre las veinte relaciones, seis privados y uno de altas). Sin RPC pública nueva ni anuncio. Cada licencia tiene fila desactivada y sin inscripción. Intentos, testigos y liquidaciones empiezan vacíos. El interruptor y los comandos privados requieren READ COMMITTED. Las entradas intervenidas toman la barrera de protocolo y leen la fila FOR SHARE antes de exigir ese aislamiento a inscritos. Las hojas ajenas a identidades protegidas pueden retornar antes. Apagar conserva inscripción, barreras, lectura, cierre y vetos.

El job postgres-fixture ejecuta el mismo archivo SQL desde s41-postgres.mjs antes y después, registra los statements del parser de release y compara su digest. Comprueba también historia ausente con objetos presentes, trigger desactivado, SELECT indebido y cobertura rota dentro de transacciones descartadas. PR338 carece del historial Nexo y del grafo completo. Se exige que checkProbe rechace ese historial aun cuando authority_ok sea verdadero. No se sustituyen pins ni se simula un preflight productivo exitoso.

### Compatibilidad de la retirada DML

Cruce de la captura Nexo S4.0 (routine, dml, trigger, edge_inventory y cron_inventory), migraciones y llamadas del repositorio. La lista exacta de relaciones está en protected del probe. La retirada de INSERT, UPDATE, DELETE, TRIGGER y TRUNCATE es global. BYPASSRLS no concede esos privilegios.

|Consumidor y entrada|Relaciones y acción|Rol efectivo, evidencia y resolución|
|---|---|---|
|POS Cloud, clientes antiguos y recuperación FIN01 v1/v2|FIN, claves, folios, ventas, partidas, pagos, Caja, auditoría y cancelaciones, alta y actualización|Wrappers DEFINER postgres y llamadas internas bajo propietario. Runner compara v2 con service_role, rechazo legacy previo y replay. Mantener las RPC.|
|Sincronización Shadow por pos_upsert_sale_shadow y pos_replicate_local_sale_v2|Venta, partidas, pagos y claves, réplica|DEFINER postgres. Comparación de réplica sin inscripción y replay. Tras inscripción bloquear réplicas nuevas sin procedencia.|
|Catálogo, farmacia y crédito por pos_upsert_product_unlimited, pos_upsert_product_batch_unlimited, pos_upsert_customer_unlimited y pos_record_customer_payment_unlimited|Productos, lotes, clientes, movimientos y deuda, escritura|DEFINER según routine. Helpers INVOKER y triggers heredan el ejecutor SQL salvo cambio de contexto. Cobertura funcional parcial con lotes, crédito y F02.|
|Wallet, ecommerce, restaurante y apartados vía dispatcher|Cuentas, entradas, presupuestos, derechos y asignaciones privadas, venta, stock y Caja|Propietario por DEFINER. Runner de canje, reversión, entrega y split. Las cinco privadas ya carecían de DML de servicio.|
|authorize-image-upload v33, manage-image-upload-lifecycle v1 y lanzo-ai-agent v51|Almacenamiento, auditoría de imágenes, tasa y RPC de uso AI|Servicio en Edge. Sin DML identificado sobre las veinte en los destinos de Nexo. Bridge QA sin despliegue acreditado.|
|Cinco jobs de 20261108180103|Expiración ecommerce comparte reservas y stock, materialización de licencia afecta autoridad, recordatorios y dos retenciones fuera de alcance|postgres según cron_inventory. Sin dependencia del grant de servicio. Runner prueba primitivas de expiración y licencia.|
|Mantenimiento, administración y scripts|clean_old_events borra license_events según 20260614232311. Scripts de concurrencia, fixtures y reconstrucciones históricas no son jobs activos|Única pública INVOKER marcada DML o dinámica en routine. Sin dependencia directa detectada. Cascadas FK internas conservan su contexto de propietario y siguen sujetas a triggers. No se certifica toda cascada.|
|Backend externo, replicación y restauración fuera del repositorio|Cualquier escritura directa o INVOKER con service_role sobre las quince públicas pierde acceso aun sin inscripción|No hay consumidor activo incompatible acreditado. El inventario externo no es exhaustivo. Verificar operadores y rutas antes de instalar. Si existe dependencia, migrar al escritor autorizado o bloquear instalación. Replicación privilegiada y propietarios requieren control administrativo separado.|

No se restauran grants. La captura y la búsqueda estática no prueban ausencia de SQL construido externamente. La instalación productiva sigue pendiente de contraste operativo externo y preflight autorizado del candidato vigente.
