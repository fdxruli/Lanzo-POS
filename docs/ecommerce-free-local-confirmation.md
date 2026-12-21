# Confirmación comercial en Free Local

El POS guarda la venta, Caja e inventario en el dispositivo. La venta y su asiento durable incluyen la identidad de conversión. Solo después de confirmar la transacción local, el POS puede enviar a la tienda la confirmación comercial. La bandeja recupera únicamente el pedido seleccionado. Si encuentra la misma venta y su asiento, permite confirmar sin volver a Pago. Si la tienda ya registró el vínculo, la bandeja reconoce ese resultado.

PostgreSQL valida el plan efectivo de Free Local, el negocio, el actor y dispositivo autenticados y los identificadores del pedido, claim, borrador, reserva de conversión e intento originales. La autorización queda registrada al reservar bajo el bloqueo del pedido. La confirmación se registra una vez y una repetición exacta devuelve el vínculo y la fecha originales. Un pedido reservado sin evidencia suficiente permanece protegido.

La confirmación admite pedidos en preparación, listos y entregas en camino. Vincular la venta no cambia el estado de entrega. Una vez vinculado el mismo intento, las transiciones normales de entrega pueden avanzar sin volver a cobrar ni producir efectos financieros Cloud.

El vínculo acredita **quién confirmó y a qué intento corresponde**. PostgreSQL no puede comprobar el commit de IndexedDB. La referencia al asiento local identifica la declaración del dispositivo. La confirmación no replica la venta, Caja ni inventario, no consume existencias Cloud y no proporciona prueba FIN01. Pro Cloud mantiene sus validaciones y sus rutas de escritura.

La migración es candidata. El workflow de aceptación la aplica a clones desechables de PostgreSQL para comprobar ambos planes. Los intentos reservados antes del cambio carecen del registro de autorización y requieren revisión si el servidor no puede confirmar su origen.
