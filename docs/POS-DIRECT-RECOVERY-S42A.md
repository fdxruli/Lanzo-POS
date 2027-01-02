# POS-DIRECT-RECOVERY-02 · S4.2-A

Contrato de servidor para S4.2-B/C. La migración incremental 20270101023000 deja vacías la acreditación y el vínculo de intentos; no siembra autorizaciones. La elegibilidad de stock se reconstruye de los movimientos autoritativos ya existentes. El POS operativo sigue intacto. Instalar, acreditar, inscribir y habilitar son decisiones separadas. En S4.1 la primera habilitación produce también la inscripción permanente.

## Perímetro

Una sola firma de PostgREST, `public.pos_direct_v1(p_license_key text, p_device_fingerprint text, p_security_token text, p_staff_session_token text, p_version integer, p_action text, p_body jsonb)`. Todos los argumentos son obligatorios. Usar POST con TLS, una transacción READ COMMITTED por acción. Las cuatro credenciales provienen de buildPosSyncAuthContext al enviar. Nunca persistirlas en el intento, logs, telemetría, URLs ni caché de la PWA.

El rol de transporte anon o authenticated solo puede invocar la firma. El propietario postgres usa search_path vacío y nombres cualificados. El actor administrativo o empleado debe tener sesión válida en el dispositivo y permiso POS. Las credenciales reales y la resolución del servidor determinan licencia, dispositivo, actor y sesión. Los controles de S4.1 vuelven a verificar el contexto, la estación, el turno, el plan, el alcance y la generación FIN01 en las operaciones correspondientes. El cliente no elige ninguna excepción de dominio.

La fachada toma los bloqueos compartidos de protocolo y corte por licencia, cohorte y contexto. La fila de acreditación y el perfil permanecen bloqueados durante el comando. El catálogo se bloquea por SKU ordenado. Las esperas, carreras o errores pueden abortar el comando. Tras un fallo se consulta el resultado. Nunca redespachar como remedio a un bloqueo.

### Acreditación fuera de la aplicación

Antes de cualquier piloto un operador autorizado debe demostrar un negocio económico único por licencia, conciliar titular, perfil, dispositivos, estaciones e historial de reutilización, y conservar evidencia externa referenciada por un UUID de revisión nuevo. La unicidad del perfil por sí sola no acredita el negocio. La revisión requiere vigencia explícita y lista positiva de productos ordinarios. La tabla privada s42_business vincula licencia y perfil, huella SHA-256 del JSONB ordenado como array de id, license_id, business_name, business_type y user_id, review_id, fecha de revisión, vencimiento y suspensión. El campo approved_products asocia cada ID aprobado con el resultado de private.s42_sku_digest para la fila acreditada. La huella excluye contadores y metadata operativa de inventario. Todo cambio comercial exige revisión. No reutilizar UUID de revisión.

La ruta ordinaria de alta para inventario por pieza conserva batch_management FIFO cuando track_stock está activo. El alta con existencia cero crea el producto sin lotes y la reposición usa pos_add_inventory_entry, que crea el lote y el movimiento protegido. El formulario no ofrece una modalidad explícita sin lotes para esta clase de producto. Esta intervención conserva FIFO y sus asignaciones de FIN01; no convierte los productos existentes a otro modelo.

No hay RPC para crear acreditaciones ni administrar cohortes. La suspensión de emisión conserva la referencia de perfil y permite read y close. Una discrepancia de identidad del negocio bloquea el acceso y exige revisión administrativa. Una renovación de la acreditación con otro review_id invalida el execute anterior. La tabla privada s42_origin enlaza la preparación nativa con el perfil y revisión en la misma transacción. No se importan ventas ni intentos anteriores. No asociar históricos de Muse.

## Descubrimiento

Enviar p_version 1 y p_action capability con {}. Respuestas válidas para el cliente V1:

| mode            | Conducta                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------- |
| NOT_ENROLLED    | Existe fila de cohorte sin inscripción. Conservar la selección de autoridad existente.        |
| ENABLED         | Admite investigar emisión directa en efectivo con inventario. Revalidar cada operación.       |
| RECOVERY_ONLY   | Conservar read, pending, discover y close autorizados. Sin preparación, sucesor ni ejecución. |
| UPDATE_REQUIRED | Versión incompatible. Exigir cliente compatible.                                              |
| UNAVAILABLE     | Falta autoridad, evidencia o contexto. Conservar protección.                                  |

Un error de transporte, JSON desconocido, esquema ausente o respuesta incompleta equivale a autoridad indisponible. Solo una capacidad explícita NOT_ENROLLED admite continuar el circuito anterior. La capacidad no es un permiso durable. No guardar como autorización offline. Una licencia inscrita no retorna a FIN01 directo ni a Shadow por suspensión. Las excepciones de ecommerce, restaurante, split y apartados conservan sus propios testigos.

## Cuerpos de V1

Objetos cerrados, máximo 65.536 bytes de representación JSONB. Cada intento tiene una identidad I con las nueve claves obligatorias order_id, nonce, root, attempt, generation, predecessor, k, h y alias. predecessor vale JSON null en generación 1. El alias es la referencia comercial s41: seguida del UUID del intento. Conservar los valores devueltos literalmente sin recalcular K/H.

| p_action          | p_body                                                                | Semántica                                                                                                                               |
| ----------------- | --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| prepare           | {order_id, nonce, request}                                            | UUID de pedido nuevo y nonce durable. El servidor fija sale.cashier_inventory.                                                          |
| read              | {nonce} o {identity: I}                                               | Lectura propia por selector exacto. No combinar referencias.                                                                            |
| execute           | {identity: I, confirm: "execute"}                                     | Solo desde la confirmación activa, misma sesión, dispositivo, actor, estación y turno.                                                  |
| close             | {identity: I, confirm: "close"}                                       | Decidir bajo exclusión o recuperar el resultado ya comprometido.                                                                        |
| prepare_successor | {previous: I, order_id, nonce, request, confirm: "prepare_successor"} | Veto comprometido, mismo pedido y composición, nuevo nonce, turno propio vigente. No ejecuta.                                           |
| pending           | {} o {after: UUID}                                                    | Hasta 20 PREPARED propios por UUID ascendente. Devuelve pending con identidades y after nulo al terminar.                               |
| discover          | {} o {after: UUID}                                                    | Devuelve attempts con identidades propias de todas las generaciones y decisiones, incluso las terminales. Misma paginación que pending. |

Ejemplo de request con un artículo revisado

```json
{
  "cash_session_id": "turno-acreditado",
  "sale": {
    "subtotal": 100,
    "total": 100,
    "amount_paid": 100,
    "balance_due": 0,
    "change_amount": 0,
    "payment_method": "cash",
    "currency": "MXN",
    "metadata": { "cloudInventoryEffects": true }
  },
  "items": [
    {
      "product_id": "producto-aprobado",
      "product_name": "Producto",
      "quantity": 1,
      "unit_price": 100,
      "line_subtotal": 100,
      "line_total": 100
    }
  ],
  "payments": [{ "method": "cash", "amount": 100, "received_amount": 100, "change_amount": 0 }]
}
```

Exigir números JSON exactos, precios y efectivo con hasta dos decimales, cantidades enteras de 1 a 9999 y entre 1 y 100 SKU distintos. El servidor contrasta nombres y precios con catálogo activo, inventariable, unitario y aprobado. Solo se admite una línea de efectivo MXN con cambio exacto. No están admitidos clientes identificados, referencias libres, tarjeta, adquirente, transferencia, crédito, pagos mixtos, recompensas, monedero, descuentos, impuestos separados, recetas, variantes ni referencias de otros dominios. El único lote admisible es FIFO sin caducidad, y cada saldo disponible debe conciliar exactamente con movimientos acreditados: `manual_in/inventory_entry` positivo, `sale_out/sale` negativo vinculado a venta y partida aplicadas, o `return_in/sale_cancellation` positivo vinculado a la venta, partida, movimiento original y cancelación completa aplicada. El comprometido debe ser cero; cualquier `adjustment`, `migration`, `manual`, borrado de stock o fuente no demostrada invalida el SKU. Una recepción antigua no autoriza un aumento posterior sin movimiento. El navegador no envía IDs de lote ni elige la asignación. Rechazar el carrito incompatible antes de construir la solicitud. No eliminar información para hacerlo parecer admisible. La certificación operacional del listado debe excluir productos regulados y negocios con modalidades obligatorias incompatibles.

## Recuperación y autorización

Persistir antes de prepare en una transacción local el vínculo del tenant, actor, dispositivo, pedido local, intento S3, order_id UUID, nonce y cuerpo exacto. Guardar después la identidad canónica íntegra, turno, importes, estado y recibo cuando exista. Un replay del mismo pedido con la misma preparación puede devolver el nonce original incluso si llega otro. No reemplazar una identidad durable contradictoria. Una pérdida de acuse se resuelve por read y, para preparación extraviada, por la misma solicitud idéntica. Nunca crear otra raíz para despejar la duda.

La respuesta de comando incluye identity, station, shift, items, total, received, outcome, prepared y solo en el positivo receipt. EXECUTED conserva el payload FIN01 original incluso tras cancelación. Proyectar sin generar cobro, folio ni movimientos nuevos. DEFINITIVELY_NOT_EXECUTED veta al intento permanentemente. No equivale a devolución de dinero físico. UNRESOLVED con prepared verdadero protege la preparación. UNRESOLVED sin identidad, denegaciones, conflictos y errores agrupados en UNAVAILABLE no demuestran ausencia. Una decisión terminal puede carecer todavía de proyección en el cliente.

### Pérdida total de referencias en S4.2-B

1. Con la misma licencia, perfil acreditado, actor y dispositivo, iniciar `discover` con `{}`, incluso tras renovar sesión, cerrar turno o suspender emisión. Si se pierde el actor o dispositivo, escalar a administración. Nunca reasignar por similitud.
2. Cada página contiene únicamente identidades I del perímetro S4.2. Con 20 resultados, enviar el último UUID de intento devuelto en `after` como cursor exclusivo. Terminar con `after: null`, incluso si hace falta una última página vacía. El orden UUID no es temporal. Reiniciar ante cambios y deduplicar por intento. La vista es viva. Una página vacía nunca certifica ausencia financiera.
3. Llamar solo a `read` con cada `{identity: I}`. Conservar líneas originales en orden con id canónico, product_id, product_name, quantity, unit_price, line_subtotal y line_total. El contrato fija efectivo MXN y cambio igual a received menos total. Usar exclusivamente la composición guardada, sin consultar precios actuales. Si faltan campos o contradicen la identidad local, proteger y escalar.
4. Conciliar la cadena por root, generation y predecessor. Proyectar una sola vez el recibo original por identidad, preservar cada veto y proteger cada preparación abierta. No inferir pago físico ni nueva autorización. El escaneo no confirma, cierra, crea sucesores ni despacha. `pending` sirve únicamente para listar PREPARED.

Cada acción sensible exige la identidad exacta o el predecesor exacto y la confirmación propia de la acción. La K/H remite al request inmutable. Se comprueba la sesión vigente y S4.1 arbitra carreras, replays y vetos. No se emite un token adicional. El marcador confirm autoriza la finalidad declarada por el consumidor autenticado y no acredita presencia humana. S4.2-B debe reservar un solo despacho durable. S4.2-C deberá separar verificación, cierre, conciliación del efectivo, preparación y confirmación de nuevo cobro. Los clientes con credenciales válidas pueden solicitar comandos directamente. La idempotencia del servidor protege un intento, no reconoce dos compras físicas sin identidad común.

## Concurrencia y factibilidad del piloto

La fachada toma el turno abierto con FOR UPDATE antes de bloquear SKU en orden de identificador. Evita que dos transacciones con FOR SHARE intenten ascender al bloqueo exclusivo de S4.1 mientras compiten por catálogo. La consulta de capacidad comparte esa sección y puede esperar al turno. El descubrimiento y lectura omiten ese bloqueo. El fixture anterior de R1 reprodujo el ciclo de locks con dos operaciones solapadas. La regresión R2 ejecuta una recepción real y un EXECUTE ya preparado en conexiones separadas, y consulta capability en una cuarta conexión. En D05 el fixture retiene explícitamente el turno en la transacción de recepción para observar recepción → producto retenido, checkout → turno retenido y capability → checkout. Esta barrera sintética no implica que la recepción ordinaria bloquee el turno. Con statement_timeout de 1.5 s, capability falló a los 1.6–1.7 s; tras liberar locks siguió respondiendo ENABLED y el contador de deadlocks no cambió.

D05 elimina el veto persistente de archivado y cancelación. Un pedido PREPARED no reserva existencias. s42_cash pide cada producto y después sus lotes en orden de id con FOR UPDATE NOWAIT. También evita esperar por un producto retenido por una cancelación que necesita el turno. Si un escritor ya posee un lote, la fachada revierte la llamada con UNAVAILABLE y UNRESOLVED. Así evita esperar por el lote mientras retiene el producto que el escritor necesita para recalcular la proyección. Si la fachada obtiene primero los lotes, el escritor puede esperar hasta el fin de la transacción. Esta garantía se limita a la inversión producto–lote examinada.

Después de una mutación, EXECUTE vuelve a validar la huella, los lotes y los movimientos. Cada predicado de movimiento debe ser verdadero, incluso si falta metadata de reversión. Un archivado incompatible impide ejecutar. READ y CLOSE conservan la identidad. Ante incertidumbre consultar READ sin reenvío automático. Una cancelación de otra venta puede devolver stock una sola vez incluso con emisión suspendida y el dispositivo del pedido ausente.

El fixture comprueba las firmas y huellas de los cuerpos instalados de pos_upsert_product_batch y pos_delete_product_batch en las tres capas de cada RPC. Los wrappers legacy_r2d aplican el límite de solicitudes antes de delegar en unlimited. Las barreras y el observador de bloqueos existen exclusivamente en clones desechables.

La regresión s42a-product.test.js recorre buildProductFormPayload → productLocalRepository.prepareProduct → productToCloudPayload y batchToCloudPayload para abarrotes por pieza. Genera el JSON exacto para la prueba PostgreSQL desde el formulario. Con stock cero no hay lote inicial. El fixture lo escribe mediante public.pos_upsert_product, recibe dos lotes con public.pos_add_inventory_entry y vuelve a recibir con la misma llave para acreditar idempotencia. Los IDs los genera el escritor. Las filas quedan vinculadas a movimientos manual_in. El stock del producto concilia con la suma de las existencias de lote. La misma regresión confirma que alta con cuatro piezas iniciales sí genera un lote inicial ordinario.

El filtro permite únicamente batch_management = {enabled:true,selectionStrategy:"fifo"}, expiration_mode NONE, bulk_data con sale.unit pza, conversión desactivada exacta, listas vacías o nulas, requires_prescription y prescription_type NULL, sin metadata farmacéutica ni rubro de farmacia. Esa pareja NULL es la que entrega el alta ordinaria de abarrotes probada; OTC explícito queda fuera por no ser una representación demostrada como no regulada. Cada lote debe estar activo, inventariable, sin vencimiento ni variante, respaldado por movimientos validados por la función privada de D04 y con comprometido cero. El request del comprador contiene solo SKU y cantidad. La función real de FIN01 bloquea producto y lotes, asigna primero por expiry_date y luego created_at e ID. Para la forma autorizada las fechas son todas nulas, por lo que el orden resultante es FIFO. No se creó un segundo almacén ni se cambió la semántica de catálogo.

RED de procedencia llamó `public.pos_upsert_product_batch` después de una recepción válida y de aprobar la huella. El writer cambió el saldo del lote y la proyección de producto de 5 a 6, sin movimiento nuevo; el saldo de movimientos siguió en 5 y el `s42_cash` anterior permitió PREPARE y EXECUTE. El recibo resultante dejó saldo actual 5 y saldo acreditado 4. GREEN exige ahora que cada saldo sea igual a la suma neta de los movimientos permitidos enlazados; una recepción vieja no cubre el incremento. El chain auditado en el repositorio es el wrapper público → `pos_upsert_product_batch_legacy_r2d`, que ejecuta el core heredado y recalcula proyección; no se observó una llamada de ese core a `pos_upsert_product_batch_unlimited`.

La evidencia previa de producción indicó 188 productos con los filtros comerciales básicos, 12 en licencias FIN01 v2 y cero elegibles con la política completa; no se consultó ni modificó el catálogo productivo en esta intervención. El fixture demuestra que el alta y la recepción ordinarias pueden producir una forma elegible futura. No acredita un negocio, no asigna un SKU real ni inscribe licencias.

La función private.s42_sku_digest ignora los contadores y campos de actualización definidos en el contrato, además de metadata.lastInventorySaleId, metadata.lastInventoryMovementAt, metadata.lastInventoryCancellationId, metadata.lastInventoryReturnAt, metadata.source y metadata.projection_recalculated_at. Los escritores ordinarios agregan estos valores al vender, recibir, cancelar o recalcular stock. El test aprueba el digest antes de la venta, confirma que venta FIFO y cancelación completa no lo cambian por metadata operacional, y verifica que la devolución restaurada sigue elegible. El costo del producto sí está en el digest: una recepción legítima con costo ponderado distinto lo cambia, bloquea `execute` y una nueva preparación hasta una nueva revisión; `read` y `close` permanecen disponibles para conservar el recibo/veto. Campos de identidad, clasificación, precio, costo y modalidad siguen en la huella.

### D06 · Costo FIFO

PREPARE y EXECUTE cotejan los lotes bloqueados con todo su historial de movimientos admitidos. Cada lote necesita recepción documentada y un único costo unitario positivo y finito. Cada movimiento debe coincidir con ese costo y tener total exacto de cantidad por costo. La metadata y el promedio del producto no acreditan por sí solos el costo. Se excluyen costos ausentes, cero, contradictorios o no finitos y adquisiciones a distintos costos dentro del mismo lote, incluso tras agotar existencias. No se infieren capas de costo dentro de un lote. Una reposición al mismo costo que conserve la huella sigue siendo elegible. Lotes separados pueden tener costos distintos. Un cambio del promedio requiere nueva revisión.

La recepción sin costo explícito puede conservar el precio de costo editado del lote y copiarlo al movimiento ordinario. En el perfil farmacia del fixture el movimiento queda sin costo. Ninguno de esos caminos puede convalidar una edición contradictoria con la recepción original. La cancelación usa la salida original y se puede consultar su recibo mediante READ aunque cambie el catálogo.

Antes de confirmar EXECUTE, la fachada verifica por línea las cantidades, costos y totales de las salidas frente a los lotes acreditados y el costo unitario final redondeado a cuatro decimales. Una discrepancia revierte la invocación completa. S4.2-B debe tratar UNAVAILABLE / UNRESOLVED como incertidumbre, consultar READ y mantener CLOSE disponible. Nunca reenviar automáticamente.

### Costo de la asignación FIFO en abarrotes

En el control anterior a esta corrección, el alta ordinaria y las dos recepciones pasan. El recorrido de pos_direct_v1 por s41_command y pos_execute_financial_operation_v2 llega a r2b_authorize_sale_financial_request_v1. R2B descarta el costo del navegador y deja el costo de lote sin definir. normalize_sale_inventory_item llama a pos_sale_jsonb_numeric, que convierte la ausencia en cero. resolve_sale_inventory_allocations_direct_rest_inv5 conserva ese cero mediante coalesce. D06 revierte la venta. En FIN01 convencional sin inscripción el control en una transacción revertida también presenta cero. La corrección general de ese circuito requiere una intervención separada.

La migración candidata ajusta únicamente private.apply_sale_inventory_effects entre los escritores compartidos. Exige la definición inicial exacta. En un despacho no farmacéutico comprueba el testigo de la transacción, la licencia, el alias de venta, la operación y la procedencia S4.2. Conserva la asignación del servidor en el mismo orden y toma el costo del lote ya bloqueado y conciliado por D06. Si falta una asignación o el costo carece de respaldo, se revierte la llamada. El cero explícito tampoco acredita adquisición para este piloto. La rama de farmacia conserva su autoridad propia.

La función finaliza los costos desde movimientos antes de que el escritor guarde el recibo idempotente. Esperar al finalizador externo de R2B dejaría el costo inicial en el recibo. La prueba compara movimientos, partidas, recibo y pos_get_sales_profit_report. Con tres piezas a 20 y tres a 35, vender una cuesta 20 y vender cuatro cuesta 95, con costo unitario de 23,75. Cada caso usa un clon independiente. Se comprueban la cancelación, devolución por lote y recuperación original. No se rehabilitan pedidos históricos.

El probe compuesto exige el cuerpo original antes de instalar y el cuerpo corregido después, además de propietario, ACL y search_path. No se modifica el probe histórico S4.1. La evidencia cubre el circuito de efectivo simple del piloto. No habilita otras modalidades ni acredita licencias.


La prueba integrada cierra un intento con veto y mide cero efectos. Otra transacción repone mientras EXECUTE real corre en otra conexión y una cuarta consulta capability con timeout. El timeout produce error; tras liberar locks capability vuelve ENABLED. El checkout descuenta una unidad del lote FIFO más antiguo, emite una sola venta, pago, folio, incremento de Caja y recibo original. Replay de EXECUTE y READ devuelven ese recibo sin efectos nuevos. Las regresiones rechazan FEFO, caducidad, variante, receta, marca sanitaria explícita y rubro farmacia. Para no simular la escritura, el fixture recupera las definiciones SQL de `pos_upsert_product` y `pos_add_inventory_entry` de las migraciones canónicas y aplica las revisiones vigentes `20261226164442`, `20261226170721` y `20261227120000` antes de crear el producto por ambas rutas reales.

## Publicación y verificación

1. Revisar el diff, el SHA de main, los pines de s42a-overlay.mjs y el estado READY de producción. Usar exclusivamente el workflow canónico con release_package canonical, isolated_release pos_direct_gateway_s42a y expected_versions 20270101023000.
2. En una intervención posterior autorizada, DRY_RUN requiere 417 versiones exactas, la huella histórica, las tres migraciones recientes identificadas por SQL, la autoridad oscura S4.1, los 50 triggers y ACL de escritores. El probe s42a se compone con el probe fijado de S4.1. Solo excluye la nueva versión del cálculo histórico. Exige ausencia previa de la fachada. Solo puede quedar pendiente el archivo fijado.
3. APPLY independiente requiere el mismo SHA, DRY_RUN_RUN_ID exitoso, marcador POS_DIRECT_GATEWAY_S42A_PROOF único y confirmación exacta APPLY 20270101023000. Comprueba de nuevo catálogo, main y despliegue. La migración se aplica en transacción con guarda de instalación oscura. No siembra ninguna fila.
4. El postflight exige 418 versiones, SQL exacto registrado, las dos tablas privadas vacías, columnas exactas con tipos, nulabilidad y defaults, PK, UNIQUE, CHECK y FK validadas con destino y triggers activos, RLS, funciones y cuerpos revisados, propietarios, permisos, identidad S4.1 y cohortes inactivas. Una repetición sobre versión ya registrada verifica dos veces el estado y termina sin push ni prueba nueva. No ejecutar el archivo SQL suelto. Si hay deriva, detener y revisar sin reparar el historial automáticamente.
5. La instalación no autoriza acreditar, inscribir, habilitar ni cobrar. Suspender emisión mantiene inscripción y vetos. No revertir mediante borrado de evidencia.

Para QA usar únicamente el clúster PostgreSQL 17 desechable del workflow Financial Checkout Recovery Acceptance. El runner s41-postgres.mjs con --isolated-fixture --s42a crea un clon para la fachada y ejercita las regresiones originales con la migración oscura instalada. El fixture tiene historial sintético y no puede sustituir el preflight productivo. Las pruebas del overlay simulan CLI, GitHub y despliegue. La pérdida de acuse se simula descartando resultados comprometidos. Red real, Dexie, Chromium, accesibilidad y actualización PWA quedan para las subetapas siguientes.
