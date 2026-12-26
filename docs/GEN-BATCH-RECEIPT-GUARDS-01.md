# Recepción de lotes físicos

El gestor de farmacia con clasificación `other`, lotes y control estricto registra la identidad en cero. **Agregar existencia** permite elegir el ID original o dar de alta un lote en la propia recepción. Esa operación utiliza el movimiento ordinario de inventario con su clave de idempotencia. No solicita fracción ni receta. Un lote que vence hoy sigue vigente hasta el cierre del día del negocio.

La identidad física se compara por licencia, producto y código de fabricante sin diferencias de mayúsculas ni espacios redundantes. Otra caducidad para el mismo código es un conflicto. Los lotes archivados conservan el código. Las variantes comerciales mantienen su selección por variante. El bloqueo de la fila del producto serializa recepción y edición. No hay índice global, fusión ni corrección de duplicados históricos. El control cubre las RPC de entrada y edición, no escrituras administrativas directas en tablas.

El costo del padre sólo se proyecta con evidencia FAR suficiente. Un cero confirmado requiere justificación, proveedor y referencia. Un costo desconocido conserva el costo padre y no acredita una adquisición gratuita.

## Activación

1. Publicar el cliente por el flujo normal tras la revisión. Comprobar actualización de PWA y revisar operaciones pendientes de tipo `product_batch:upsert` con aumentos. El cliente anterior permite guardar esos aumentos e incluso asociarlos a caja. No reproducirlos como entradas ni vaciar colas automáticamente.
2. Una vez conciliadas las operaciones anteriores, comprobar firmas y aplicar una vez `20261227120000_gen_batch_receipt_guards_01.sql` por el historial canónico. Si hay desviación, detener la activación. Verificar historial, definiciones, permisos y ausencia de cambios en los lotes históricos.
3. Muse debe comprobar en Cloud y Free Local, con propietario y operador autorizado, identidad en cero, recepción 3 + 2 al mismo ID, doble pulsación, conflicto de caducidad, archivado, ayer y hoy en la zona del negocio. Con A a 90 y B de dos unidades a 70 verificar stock 7 y costo 84.2857, sin cambio de precio. Contrastar evidencia incompleta, medicamento VI y variantes Apparel. Usar datos sintéticos nuevos sin movimientos de caja ni ventas.
