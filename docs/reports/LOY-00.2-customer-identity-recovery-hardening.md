# LOY-00.2 · Bloque 01

BASE `21de9d4cc761161ad7e2961298da92c4371f80d3`. GitHub confirma el merge y el HEAD funcional del PR #611, `6b120f9251581d17a97c9f2ee73b97f15510bccf`. Las ejecuciones 46266849654 y 46266849950 figuran exitosas. Los checks de Vercel para Lanzo POS y Lanzo Store en `main` también figuran exitosos. Dependencias instaladas con `npm ci` a partir del lockfile.

## Evidencia y cambios

- La lectura de catálogo productivo confirma `20261127054627` como última migración y RLS activa en clientes y ventas. Hay 54 ventas Cloud identificadas, todas con una fila de cliente del mismo negocio al momento de la consulta. La consulta fue agregada y omitió datos personales.
- La migración del candidato protege la escritura ordinaria de contado Cloud sin cambiar el contrato del recibo ni las tablas. El error PostgreSQL explícito permite recuperar el pedido vinculado tras una primera transacción rechazada. Un estado indeterminado conserva su protección.
- El borrador encolado y su outbox se persisten de forma atómica. Los ACK del drain deben confirmar el ID pedido. Una versión que el pull ya aplicó o conservó sigue disponible cuando llega un ACK anterior. Las operaciones Cloud de archivado llevan el contexto capturado a la confirmación local.
- El directorio muestra un error recuperable si falla la lectura y conserva una lista parcial visible si falla la paginación.
- El runbook de LOY-00.1 y los diagnósticos FIN01 siguen siendo el punto de entrada de soporte. D05 y cliente B requieren una lectura redactada en sus terminales originales. No se hicieron lecturas puntuales adicionales de las ventas candidatas ni se recreó el cliente.

## Validación y despliegue

Las suites locales distinguen transporte simulado, integración sobre Dexie con IndexedDB de prueba y ejecución SQL aislada del fixture PR338. El fixture SQL cubre invitado, cliente válido y rechazos de cliente inexistente, archivado o de otra licencia. Comprueba rollback, idempotencia tras archivado y aplicación única de venta, pago, caja e inventario. La aceptación de GitHub reutiliza el servicio PostgreSQL existente. Las consultas productivas de catálogo y conteos son de solo lectura.

Orden de activación elegido: publicar primero el build capaz de interpretar el nuevo código y verificar su cobertura en terminales, luego aplicar la migración con lock timeout operativo y verificar OID, grants, definición y recuperación de recibos. Los builds anteriores mantienen sus rutas y recibos, pero un nuevo rechazo de identidad en esas terminales puede requerir actualización para la recuperación guiada. Mantener una copia autorizada de `pg_get_functiondef` antes del cambio permite restaurar la definición previa con `CREATE OR REPLACE`. La restauración debe quedar registrada como migración correctiva. No se aplicó DDL productivo desde el candidato.

Free y las ventas Local conservan la autoridad de IndexedDB. Pro Cloud aplica las nuevas garantías de directorio y contado. Shadow sigue usando el escritor de réplica y sus protecciones del PR #611. El trabajo pendiente incluye proteger la ventana anterior a la persistencia de las mutaciones de directorio realizadas online, confirmar la cobertura de escritores Cloud especiales y validar el rechazo con el dispatcher v2 en un entorno autorizado.

## Aceptación final de Muse

1. En D05, comparar pedido, intento, dispositivo y recibo en la terminal original. Aplicar el runbook si se establece coincidencia. Un importe o lote común no acredita identidad.
2. En cliente B, conservar solo ID abreviado, estado de fila, estado del outbox, versión Cloud, cursor y coincidencia de negocio y actor. Usar una copia autorizada o lectura no destructiva.
3. Con dos terminales del mismo negocio, crear un cliente QA offline, reiniciar, reconectar y verificar confirmación y un único ID. Editar en paralelo y observar la conciliación o el conflicto.
4. Probar en un build habilitado cliente Cloud vigente, cliente todavía pendiente en Local y venta invitada. En el rechazo, verificar el pedido y corregir la selección. Ante una respuesta perdida, comprobar el recibo original y una sola aplicación de efectos.
5. Cambiar de actor o dispositivo con un resultado indeterminado y comprobar que la nueva sesión no se atribuya la operación ni pueda modificar el pedido protegido.

[Roadmap](../loyalty/ROADMAP.md) · [Hallazgos](../loyalty/FINDINGS-REGISTER.md) · [Contratos](../loyalty/TRANSACTIONAL-CONTRACTS.md)
