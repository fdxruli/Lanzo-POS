# Contratos transaccionales para fidelización

## Identidad comercial

El ID persistido identifica al cliente dentro del negocio. El directorio Local y el Cloud transportan el mismo ID. Nombres, teléfonos y direcciones son atributos editables. El índice de teléfono normalizado se aplica a registros activos por licencia en Cloud. Los homónimos legítimos y los registros históricos conservan su identidad. El cliente comercial, la cuenta autenticada, el actor operativo, el dispositivo y la estación tienen ciclos de vida independientes.

Cloud valida la identidad de contado contra `pos_customers` dentro de la transacción de escritura y retiene un lock de fila compartido hasta concluirla. Invitado conserva ID nulo. Crédito conserva la validación y proyección financieras existentes. Las respuestas idempotentes y los recibos previos conservan la identidad histórica aun cuando se archive el cliente. La migración LOY-00.2 formaliza el contrato en el motor ordinario de contado, compartido por el checkout Cloud de contado con y sin inventario. PR #612 está fusionado; la activación de `20261129143225` continúa pendiente hasta acreditar la cobertura del frontend compatible en las terminales Cloud.

## Persistencia, confirmaciones y conflictos

Altas, ediciones y archivados persisten el cambio pendiente y su mensaje en una transacción IndexedDB antes del primer despacho. La fila vincula ID, licencia, actor de origen, operación, clave, payload y base OCC. En línea, el repositorio reclama la fila con el mismo mecanismo que el drain. El archivado permanece pendiente y visible hasta recibir la proyección confirmada. Una respuesta perdida o incompleta retiene la misma clave y payload para replay. Ante el agotamiento de reintentos automáticos, el operador de origen puede reanudar la misma operación desde el directorio. La aplicación del ACK o registro de conflicto y el cierre del claim comparten una transacción. Un ACK de un claim anterior no puede cerrar una reclamación posterior. Las filas históricas mantienen sus metadatos. El ACK requiere éxito explícito y el mismo ID que se envió. Una confirmación de escritura cubre solo esa escritura. Cuando una lectura ya observó una versión más nueva, el ACK del pendiente conserva esa versión observada. Una base OCC divergente se reconcilia únicamente tras un VERSION_CONFLICT de la operación en curso. La modificación derivada guarda el vínculo causal y el nuevo payload, clave y versión esperada antes de despachar. Si los campos se superponen, el conflicto conserva evidencia para conciliación.

El snapshot V3 valida tenant, cursor, cobertura y referencia. Una página filtrada o parcial solo prueba los registros que devuelve. Los cambios aplica­dos preceden al avance de cursor. Se preservan borradores y conflictos frente a respuestas incompletas. El archivado se transporta como estado explícito. La proyección de deuda pertenece al contrato de crédito.

## Recuperación FIN01

Local y Cloud tienen autoridades financieras propias. Shadow replica una venta ya confirmada en Local con su mensaje durable original. La autoridad Cloud para una venta identificada se verifica dentro del efecto transaccional. Los recibos FIN01 son recuperables por la identidad y el hash del intento original. Una proyección pendiente o fallida se reconcilia con ese mismo recibo y el lease coordina el acceso concurrente.

El pedido conserva su protección mientras falta un resultado definitivo. Las excepciones de liberación automática son el intento preparado con prueba durable de cero despachos y el primer despacho ordinario de contado con el rechazo PostgreSQL exacto `P0001 / CASHIER_CUSTOMER_UNAVAILABLE`, con detalle `LOY_CASHIER_CUSTOMER_PRE_EFFECT_ROLLBACK_V1` y persistido como `SERVER_ROLLBACK`. Se exige el vínculo exacto con pedido, intento y la autoridad de origen. La verificación cierra el intento y libera el pedido en la misma transacción. La fila terminal conserva la clave y el hash. Si la clave base pertenece a un intento terminal liberado, una nueva confirmación explícita con otro intento de checkout usa su propio identificador. Pérdida de respuesta, falta de recibo, discrepancia de identidad y expiración de lease conservan la protección.

El runtime ejerce autoridad sobre la apertura y uso de la base del negocio. Las RPC y escrituras asíncronas se cercan por contexto. Para una terminal compartida, una generación posterior puede recuperar un intento únicamente bajo el contrato de identidad original de actor, negocio y dispositivo. El cambio de licencia o sesión obliga a reevaluar autoridad.

[Arquitectura de aislamiento](../LOCAL-TENANT-ISOLATION.md) · [Recuperación de terminal](../runbooks/LOY-00.1-muse-terminal-recovery.md)

## Autoridad comercial y financiera

La autoridad se decide por modalidad, no por el botón o la copia visible en otra terminal. Local y Free confirman ventas en IndexedDB. Cloud confirma operaciones ordinarias mediante PostgreSQL. Shadow conserva la autoridad Local y replica el hecho confirmado; no crea un segundo cobro ni una compensación Cloud. El checkout nunca usa IndexedDB como respaldo financiero de una confirmación Cloud incierta.

| Operación | Autoridad financiera | Inventario y caja | Identidad y comprobante | Recuperación y cancelación |
| --- | --- | --- | --- | --- |
| Local y Free | Dexie, dentro del contrato de `executeSaleTransactionSafe` | Repositorios locales de inventario, caja y crédito; cada escritor conserva sus límites | `saleId` estable, identidad de línea conservada en el snapshot y recibo Local | Reintento/recuperación de commit Local con la misma identidad. `cancelSaleCore` usa compensación Local idempotente y conserva el recibo original. |
| Farmacia Pro Cloud, contado y pagos mixtos | PostgreSQL por `salesCloudCashierService` y el escritor SQL Cloud de caja | La RPC autoritativa consume inventario/lotes y registra solo el efectivo aplicado a la sesión; medios electrónicos quedan separados | ID de venta e intención FIN01 estables; `customer_id` nulo para invitado o validado contra el tenant; recibo recuperable de Cloud | Resultado indeterminado conserva la protección FIN01 y consulta el recibo original. Cancelación por el escritor Cloud vinculado a la venta y a su ID de idempotencia. |
| Crédito Cloud y abonos | PostgreSQL por los escritores de crédito/ledger; distinto del contado ordinario | Ledger de cliente y pagos; el movimiento de caja corresponde al tender recibido aplicable | Cliente canónico, sale ID, ledger charge/payment y sus referencias | Reutiliza los contratos de identidad, saldo y replay existentes. Abono no es una venta nueva. |
| Shadow | Dexie Local es la única autoridad financiera | El mensaje durable conserva el snapshot; la réplica no cobra ni vuelve a descontar stock | IDs y recibo originales Local | Sin compensación Cloud para venta ya replicada en este bloque; ese contrato es del Bloque 04. Cancelación Local solo procede por las guardas de no despacho y los casos explícitamente certificados. |
| Apartados, división de venta/mesa, ecommerce y otros escritores especiales | Escritor específico por modalidad | Contrato propio; no inferir que comparte la transacción del checkout ordinario | La operación conserva sus propios IDs y comprobante | No incluir como preparada para LOY-01 hasta comprobar en su escritor específico identidad, pagos, reversión e idempotencia. |

La tabla describe los escritores identificados en el repositorio y no prueba por sí sola el despliegue de cada RPC. Los commits SQL conservan su propia prueba de contrato. Para cancelaciones, `ALREADY_CANCELLED` y el resultado indeterminado conservan la respuesta original: un reintento consulta/recupera esa compensación y no crea otra.

## Dinero, descuentos y partidas

El límite de aceptación financiera compara en centavos usando `Money`; no acepta diferencias de total, pago aplicado o saldo que oculten un centavo. Los importes que aparecen en una fila tienen semánticas separadas: total de venta; tender aplicado; efectivo recibido; cambio; saldo de crédito; y reembolso. El cambio se admite solo en efectivo y debe conciliarse como recibido = aplicado + cambio. La caja recibe el importe aplicado en efectivo en la sesión de la venta; tarjeta y transferencia no se suman al efectivo físico.

Cada partida conserva su snapshot de producto/línea, cantidad y precio, descuento individual, `lineTotal`, costo cuando fue capturado e identidad de venta. El descuento global continúa en el snapshot de venta y se valida contra la autoridad Cloud. Para estadísticas Local, informes de producto y reportes de utilidad Cloud, su importe de mercancía se atribuye proporcionalmente sobre el total de las partidas después de descuentos individuales. La partición se calcula en centavos con el método de mayores restos; los restos iguales se desempatan por ID de partida y luego orden persistido. La suma atribuida coincide con el descuento global cuando los datos de origen concilian. Impuestos, envío y otros cargos no se distribuyen por esta regla.

La atribución en informes se deriva de los snapshots persistidos y no consulta el catálogo actual. En Cloud, la migración LOY-00.3 agrega al reporte `sale_discount_allocated` y `attributed_line_total`; conserva el `line_total` almacenado. Si descuento total y descuentos de línea no permiten demostrar la porción global, la atribución y la rentabilidad de esas líneas son `unknown`/`incomplete`, no se reconstruyen con reglas actuales. Esa migración está preparada en la rama del Bloque 02 y no ha sido aplicada.

El costo capturado como `inventoryCostTotal` representa el costo total de esa partida/movimientos, no un costo unitario para multiplicar otra vez por cantidad. `cost`/`unit_cost` representa costo unitario guardado en la venta. Cero es conocido solo con evidencia explícita de captura en el snapshot o procedencia Local de recepción, lote o catálogo a la fecha de la venta; la etiqueta genérica `inventory_movement` no basta por sí sola. Cero legado sin procedencia y nulo/ausente permanecen desconocidos. Las reservas conservan el valor nulo o registrado junto con su fuente. El contrato Cloud FAR-001 mantiene incompleto el costo de farmacia si falta costo en cualquier movimiento de la partida. El análisis de utilidad histórica no se completa con el costo actual del catálogo. Cancelaciones conservan el lote/movimiento original y el vínculo de restitución, sujeto a las reglas de merma y devolución vigentes. PR127 comparó BASE y candidato: 63 firmas exactas compartidas, sin fallos exclusivos del candidato.

## Hecho confirmado y reversión

Un hecho comercial confirmado es una venta cerrada, con identidad estable, partidas y pagos persistidos en su autoridad, y un recibo recuperable de ese mismo escritor. La confirmación no significa que todas las proyecciones Local, notificaciones o mensajes posteriores hayan terminado. Una falla de proyección/mensaje no autoriza un segundo cobro.

Una cancelación soportada es un hecho compensatorio vinculado a la venta original: identifica los importes efectivamente aplicados y reversibles, método, permisos, motivo, actor y sesión; registra los efectos de inventario, caja y crédito que correspondan; conserva recibo y es idempotente. El asiento interno de reembolso no acredita devolución de fondos por un proveedor externo. No se crea un efecto financiero de cancelación sobre una copia Shadow.

Los reembolsos Local se limitan a importes reembolsables por medio y a reversiones aún no registradas. Reposición de inventario, no devolución y merma conservan su contrato por partida/lote. Las operaciones sin reversión certificada permanecen excluidas de cualquier acumulación futura.

## Aislamiento, concurrencia y reportes

Las transacciones Cloud llevan licencia, actor, dispositivo y estación; el identificador idempotente y los locks autoritativos delimitan ventas, inventario, crédito y caja. La sesión de caja se valida en el escritor y se registra con su ID: un resultado tardío no cambia la sesión/actor original ni se redirige a una sesión distinta. En Local, la venta y sus efectos propios se protegen por las transacciones Dexie y ActorRuntime. RLS, grants y permisos existentes no se relajan en LOY-00.3.

Los reportes se concilian solo con igual negocio, modalidad, autoridad, periodo/zona, alcance de estaciones, estados y cobertura. `total` es venta; importe aplicado y abonos miden cobros; saldo pendiente mide crédito; tender de efectivo y pago electrónico son categorías distintas; cancelación/reembolso no se suman doble. Costo o descuento sin evidencia deja utilidad como incompleta. Un error de consulta no se transforma en cero oficial. El resumen local no sustituye el reporte Cloud final.

## Preparación técnica futura (no son reglas de acumulación)

| Modalidad | Identidad estable / cliente | Importe de partida / confirmación | Reversión | Estado técnico para LOY-01 |
| --- | --- | --- | --- | --- |
| Farmacia Pro Cloud ordinaria con cliente | Sí, sujeta a migración LOY-00.2 activa en todas las terminales | Snapshot y recibo Cloud; descuentos globales con atribución de reporte | Escritor Cloud idempotente | Condicional a activación LOY-00.2 y validación de Muse |
| Farmacia Pro Cloud invitado | Venta estable; cliente nulo | Snapshot/recibo Cloud | Escritor Cloud | Sin identidad de cliente, no apta para beneficios ligados a cliente |
| Local/Free | ID y cliente del snapshot Local | Dexie como autoridad; costos desconocidos siguen desconocidos | Reversión Local certificada | Preparación por venta; sincronización y reglas LOY-01 deben aprobarse por separado |
| Shadow | Conserva IDs/recibo de la venta Local | Una autoridad Local; réplica no es otro hecho financiero | Compensación Cloud replicada reservada al Bloque 04 | Excluida hasta cerrar Bloque 04 |
| Crédito/abonos | Cliente y ledger tienen autoridad específica | Deuda originada distinta de tender cobrado; abono tiene identidad propia | Cancelación/compensación del ledger existente | Apta para evaluar técnicamente solo tras probar cada escritor; no define cuándo acumula |
| Apartado, split, ecommerce y devoluciones parciales | Puede variar por escritor | Contratos separados; no asumidos iguales al checkout ordinario | Revisión por modalidad pendiente | Excluida hasta certificar su contrato de reversión e identidad |

La preparación técnica no aprueba elegibilidad de productos, base gravable, porcentajes, puntos por abonos, expiración, campañas, canje ni reglas de cliente invitado. Esas decisiones quedan para LOY-01.
