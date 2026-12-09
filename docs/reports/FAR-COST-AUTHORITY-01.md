# FAR-COST-AUTHORITY-01 — draft / BLOCKED

Base auditada: b27d51deae6af271f3f9b7b3c1df03780c5aaa56.
La migración se preparó a partir de las definiciones instaladas consultadas en Supabase exclusivamente en lectura. No fue aplicada. No se hicieron ventas ni escrituras de datos de producción.

## Diagnóstico y contrato

- El costo operativo de lote no expresa por sí mismo autoridad financiera: el catálogo y los lotes pueden contener cero por defecto y la recepción previa usa COALESCE.
- Se añade intención de recepción `farCostRequestV1` y evidencia `farCostAuthorityV1`, en metadata ya existente. El cero requiere comprobante, proveedor, razón e importe exactamente cero; el cero legacy no confirma costo. No se crean columnas ni tablas.
- La venta Cloud reconstruye evidencia a partir de movimientos del mismo tenant, producto y lote, sin aceptar autoridad de la partida enviada por cliente. La proyección del lote expone evidencia al serializar. Se conserva el valor operativo y el orden FEFO.
- El reporte requiere cobertura de cantidades y coherencia de costo. Se conservan los caminos legacy de costo positivo y la recuperación documentada preexistente. Las nueve partidas históricas señaladas no se rellenan ni se modifican.
- La historia de un mismo lote con entradas heterogéneas o cobertura no demostrable se trata conservadoramente como desconocida, incluso tras agotarlo y reabastecerlo: no se introduce una nueva política de asignación monetaria por unidades.

## Bloqueos de aceptación

- La resolución Cloud de asignaciones todavía usa el contrato anterior de costo (incluye NULLIF de cero); el registrador de movimientos puede reconocer cero a partir del ledger, pero debe demostrarse coherencia de las asignaciones y de inventory_component, así como de la partida finalizada.
- Revisar cobertura de todos los caminos de sincronización (snapshots, incrementales, restauración y mapper inverso), creación/edición de catálogo y checkout Store. No se certifica paridad end-to-end ni compatibilidad de clientes antiguos.
- Validar que todas las llamadas al registrador de movimiento reservan el marcador de recepción al flujo autenticado y que no existe vía alternativa de inyección.
- Ejecutar las pruebas JS y SQL aisladas, incluyendo cancelaciones, múltiples lotes, cobertura parcial, reintentos, aislamiento y regresiones de otros rubros. El fixture SQL añadido utiliza la infraestructura FAR-001; no equivale a una prueba del checkout RPC completo. No hay resultados de ejecución local.
- Comprobar costo de consulta del ledger y permisos/definiciones vigentes antes de autorizar aplicación; no se ha medido rendimiento ni se certifica equivalencia completa de la cadena de migraciones.

## Orden de despliegue propuesto (no autorizado todavía)

1. Resolver los bloqueos de arriba y revisar los checks del HEAD exacto. Comparar las definiciones, firmas, propietarios, ACL, search_path, RLS y dependencias actuales con las de la auditoría, y guardar las definiciones previas para recuperación. Si hubo deriva, detener.
2. Solicitar autorización explícita para la migración financiera. Ejecutar la migración de forma transaccional, antes del frontend nuevo; comprobar funciones y permisos sin modificar ventas reales. No hacer backfill.
3. Publicar frontend compatible tras verificar backend y clientes antiguos. No liberar mientras un cliente antiguo pueda interpretar un costo desconocido como costo cero confirmado.
4. QA funcional posterior a la aprobación, sin generar ventas en negocios reales para esta tarea.

## Recuperación

Si falla la aplicación, revertir la transacción y no desplegar frontend. Si falla tras confirmar, detener la introducción de nuevas recepciones del protocolo hasta recuperar compatibilidad; preferir corrección hacia adelante. Cualquier rollback debe ser una migración revisada y autorizada, usando las definiciones exactas capturadas antes de aplicar. No borrar metadata, movimientos ni partidas. El reporte anterior puede dejar ceros nuevos como incompletos: no sustituir evidencia por costo de catálogo ni recalcular ventas históricas.

Estado: BLOCKED, borrador no fusionable para producción desde el punto de vista de aceptación técnica. No usar como autorización de despliegue.
