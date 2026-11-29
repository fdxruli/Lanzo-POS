# Contratos transaccionales para fidelización

## Identidad comercial

El ID persistido identifica al cliente dentro del negocio. El directorio Local y el Cloud transportan el mismo ID. Nombres, teléfonos y direcciones son atributos editables. El índice de teléfono normalizado se aplica a registros activos por licencia en Cloud. Los homónimos legítimos y los registros históricos conservan su identidad. El cliente comercial, la cuenta autenticada, el actor operativo, el dispositivo y la estación tienen ciclos de vida independientes.

Cloud valida la identidad de contado contra `pos_customers` dentro de la transacción de escritura y retiene un lock de fila compartido hasta concluirla. Invitado conserva ID nulo. Crédito conserva la validación y proyección financieras existentes. Las respuestas idempotentes y los recibos previos conservan la identidad histórica aun cuando se archive el cliente. La migración LOY-00.2 formaliza el contrato en el motor ordinario de contado, compartido por el checkout Cloud de contado con y sin inventario.

## Persistencia, confirmaciones y conflictos

Una edición encolada conserva ID, negocio, clave de operación, base OCC y payload. En nuevas colas, el borrador y el outbox quedan en una transacción IndexedDB y el mensaje conserva el actor de origen. Las filas históricas mantienen sus metadatos. El ACK requiere éxito explícito y el mismo ID que se envió. Una confirmación de escritura cubre solo esa escritura. Cuando una lectura ya observó una versión más nueva, el ACK del pendiente conserva esa versión observada. Las versiones OCC divergentes se reconcilian con la base, la edición y el estado Cloud. Si los campos se superponen, el conflicto conserva evidencia para conciliación.

El snapshot V3 valida tenant, cursor, cobertura y referencia. Una página filtrada o parcial solo prueba los registros que devuelve. Los cambios aplica­dos preceden al avance de cursor. Se preservan borradores y conflictos frente a respuestas incompletas. El archivado se transporta como estado explícito. La proyección de deuda pertenece al contrato de crédito.

## Recuperación FIN01

Local y Cloud tienen autoridades financieras propias. Shadow replica una venta ya confirmada en Local con su mensaje durable original. La autoridad Cloud para una venta identificada se verifica dentro del efecto transaccional. Los recibos FIN01 son recuperables por la identidad y el hash del intento original. Una proyección pendiente o fallida se reconcilia con ese mismo recibo y el lease coordina el acceso concurrente.

El pedido conserva su protección mientras falta un resultado definitivo. Las excepciones de liberación automática son el intento preparado con prueba durable de cero despachos y el primer despacho ordinario de contado con el rechazo PostgreSQL exacto `P0001 / CASHIER_CUSTOMER_UNAVAILABLE`, persistido como `SERVER_ROLLBACK`. Se exige el vínculo exacto con pedido, intento y la autoridad de origen. La verificación cierra el intento y libera el pedido en la misma transacción. La fila terminal conserva la clave y el hash. Si la clave base pertenece a un intento terminal liberado, una nueva confirmación explícita con otro intento de checkout usa su propio identificador. Pérdida de respuesta, falta de recibo, discrepancia de identidad y expiración de lease conservan la protección.

El runtime ejerce autoridad sobre la apertura y uso de la base del negocio. Las RPC y escrituras asíncronas se cercan por contexto. Para una terminal compartida, una generación posterior puede recuperar un intento únicamente bajo el contrato de identidad original de actor, negocio y dispositivo. El cambio de licencia o sesión obliga a reevaluar autoridad.

[Arquitectura de aislamiento](../LOCAL-TENANT-ISOLATION.md) · [Recuperación de terminal](../runbooks/LOY-00.1-muse-terminal-recovery.md)
