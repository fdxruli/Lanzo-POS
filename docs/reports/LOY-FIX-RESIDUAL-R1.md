# LOY-FIX-RESIDUAL-R1

**Candidata parcial para revisión.** La devolución de asignaciones de crédito y la aceptación integrada pendiente impiden emitir READY FOR MERGE.

## Baseline y fuentes

- BASE y merge de [#621](https://github.com/fdxruli/Lanzo-POS/pull/621) verificados: `e3293158da65e9b8a3924247dea86b172e0911a2`. HEAD aprobado de #621: `44915ef84cd5c0c1cdc343e6aaa9c6b24ad43090`. [#620](https://github.com/fdxruli/Lanzo-POS/pull/620) permanece abierto y documental.
- Deploys de QA en infraestructura productiva, ambos READY al BASE: [POS](https://vercel.com/fdxrulis-projects/lanzo-pos/2Z8w8wgVpsWejiZs7ZYpsGUun6nm) y [Store](https://vercel.com/fdxrulis-projects/lanzo-store/8Nd1xDvXMvgVqrtEcF6Wc4BtFsZV).
- Ledger productivo consultado en lectura: 377 versiones, última `20261202220000`.
- Evidencia funcional primaria disponible: observaciones y conciliación de AUD-FINAL-PROD-R1 reproducidas en la solicitud. El archivo adjunto independiente no apareció entre los archivos accesibles ni en el checkout. Las comprobaciones de catálogo y el expediente de #621 complementan ese relato.

## Matriz de aceptación

| Identificador | Evidencia y cambio | Alcance de validación |
| --- | --- | --- |
| MUSE-FINAL-P1-001 | El componente leía `features.activeRubros` aunque `usePos` devuelve `isPharmacyBusiness`. Se consume ese atributo y se comprueban caja Cloud habilitada y operable, licencia, flags, entitlements, conectividad y exclusiones de mesa/ecommerce. | La composición `usePos → PosPageContent → PosModals → PaymentModal` verifica visibilidad, pérdida/retorno de conexión, pérdida de autoridad, efectivo aplicado $50, recibido $60, cambio $10, tarjeta $100, tarjeta+transferencia y total inválido. El callback de despacho se captura en el fixture. Se reutiliza [PostgreSQL #621](https://github.com/fdxruli/Lanzo-POS/actions/runs/46955603463) para dos pagos, inventario y cancelación con $50 de efectivo. Recibo/historial en la sesión de operador y liquidación electrónica de extremo a extremo quedan para aceptación focalizada. |
| R1-CRE-07 | El catálogo efectivo contiene el escritor de abonos y la guarda `SALE_HAS_SUBSEQUENT_CUSTOMER_PAYMENTS` en los contratos de cancelación. No apareció un escritor autoritativo de devolución de asignaciones en los RPC revisados. | Política aprobada. Implementación autoritativa y coberturas de devolución/cancelación pendientes. La guarda y FM-01-000048 siguen intactas. |
| R1-STO-06 | `EC-00000200` tiene una reserva de checkout de 1 por $19. El evento de reserva registró compromiso 0→1 y stock 17→17. Expiró el 3 de diciembre a las 00:45:28 UTC, se liberó a las 00:50 UTC y ahora producto/lote tienen 17 físicos y 0 comprometidos (versiones 6/5). El lote vence el 30 de junio de 2027. Solo constaban eventos de alta de catálogo, en versiones 2/1. Las definiciones efectivas de los dos escritores coinciden con `20260910075733` y carecían de publicación de catálogo POS. | La candidata publica producto y lote por el canal transaccional existente a la versión escrita. El mapper permite bajar el compromiso Cloud conocido sin descartar un compromiso Local de procedencia incierta. Fixture PostgreSQL 17.6 acredita reserva/lote elegible, fallo por falta de stock, expiración, liberación, repetición de finalización, producto ilimitado, consumo del compromiso tras el decremento simulado del escritor de venta, stock físico constante al reservar/liberar y eventos de las versiones resultantes. Fixtures de mapeo acreditan 17→16→17 disponibles. El fixture extendido ejecuta el escritor efectivo de finalización de conversión con sus triggers y verifica reintento sin doble efecto. El decremento inicial de la venta se suministra como efecto previo en ese fixture. Dos conexiones PostgreSQL compiten por la última unidad; la segunda espera el lock y recibe inventario insuficiente. Las pruebas Dexie consumen desde cursores independientes y conservan los compromisos de procedencia incierta al reconectar. El fixture ejecuta también la rama de reintento del RPC público efectivo sobre el pedido reservado, verifica la misma identidad y rechaza contenido distinto bajo la misma clave. Queda pendiente la prueba conjunta del escritor de venta y la UX de dos terminales. |
| MUSE-FINAL-P2-002 | `SalesHistory` se desmontaba al cambiar de vista. Se elevó el estado de filtros al Dashboard y se vinculó al contexto de negocio, actor, alcance y generación. | Prueba de Dashboard con historial real selecciona Canceladas, pasa por Estadísticas, vuelve y limpia filtros. Los filtros conservan alcance de página y el rango de consulta sigue fijo. |
| R1-CAJ-04 | La diferencia histórica de $340 sigue sin causa demostrada. En el código, el fallback de caja Cloud podía mostrar como efectivo teórico una combinación de fondo y totales disponibles localmente sin agregado autoritativo. | La tarjeta ahora muestra verificación pendiente para ese fallback e identifica el último saldo Cloud disponible en modo de solo consulta. Fixture de tarjeta con proyección real cubre hidratación de importes y cambio de turno. Los importes de venta, abono, electrónico y cancelación se suministran como snapshots, sin simular sus escritores en esta prueba. |
| MUSE-FINAL-P0-001 | **ACTIVE INCIDENT — AUTHORITATIVE EVIDENCE PENDING**. | El incidente individual conserva el bloqueo hasta disponer de evidencia autoritativa vinculada. Las operaciones independientes de Muse acreditan continuidad. |
| R1-REP-05 / R1-DES-07 | $1,061 brutas − $80 canceladas = $981 netas. Descuento individual y atribución global conservan sus propios importes. | Sin cambio de reporte. El snapshot exacto de puntos queda en LOY-01. |

Se conserva la aceptación reportada de descuentos $90/$81, crédito ordinario, abonos y distribución, liquidación, abono electrónico, cancelaciones validadas, Store, costo cero, notificaciones y etiquetas de lotes. Se conservan los importes reportados de $931 cobrados, $420 de crédito pendiente y $845→$1,496 en caja. La búsqueda por importes reportados en sesiones recientes del negocio del pedido no devolvió una coincidencia verificable. Hace falta la identidad de la sesión y captura de cobertura de Muse para explicar históricamente la diferencia de caja.

## Política aprobada para crédito

La unidad aprobada es el saldo reversible íntegro de una asignación acreditada. Un abono distribuido conserva las asignaciones hermanas. El efectivo sale de la sesión abierta y operable del actor que entrega la devolución, con vínculo al ingreso original, ambas sesiones, estación, dispositivo, actor y recibo. Los medios electrónicos preservan su medio y registran un hecho interno sin salida física ni afirmación de ejecución bancaria.

El catálogo efectivo confirma una dependencia técnica en la cancelación histórica. `pos_cancel_cloud_sale_apply_fase6e_legacy_r1` vincula el movimiento compensatorio a la sesión de ingreso y vuelve a calcular sus totales. Además, el preview histórico bloquea abonos posteriores por cliente y el wrapper de aplicación comprueba asignaciones explícitas. El camino nuevo necesita una variante admitida por FIN01 que preserve el cierre anterior y bloquee abonos posteriores con saldo reversible o cobertura incierta. La operación de devolución y la cancelación deben tener recibos y confirmaciones independientes. La política ya autoriza la caja actual; esta dependencia pertenece al código del escritor, no a una decisión comercial.

La aceptación de la futura extensión debe conciliar en un fixture venta $100, inicial $20, posterior $30 y deuda $50. Tras devolver el posterior y cancelar, exigir venta cancelada, deuda $0, neto cobrado $0, reversión acumulada $50, inventario según disposición, caja según medio y recibos FIN01 durables. Incluir abono compartido, liquidado, electrónico y previamente revertido, pérdida de respuesta, reintentos, carrera con abono/cancelación y rechazo de actor, negocio o caja sin autoridad.

## Liberación

- Migración candidata `20261203041351`, exclusivamente de sincronización de reservas. El overlay `loy_fix_residual` fija el conjunto de 377 versiones y el hash de la candidata. `prepare` y `verify` se comprobaron contra la lista de versiones y nombres obtenida en lectura; el DRY_RUN definitivo usa el fetch canónico privado.
- Tras cerrar criterios y autorizar por separado la producción, revisar el diff y CI, fusionar el PR, correr `DRY_RUN` sobre el SHA actual de main con la lista exacta de migraciones revisadas, aprobar `APPLY` explícito, confirmar el ledger y comprobar deploys y sincronización. El parche POS acepta los contratos anteriores y la nueva migración no exige una versión nueva de cliente para ejecutar los escritores, por lo que el despliegue automático asociado al merge es compatible con el orden.
- Build sintético POS/Store aprobado. Presupuesto observado en esta revisión: 6,364,621 B, 32 JS y 2,630,373 B para el recurso mayor. Límites: 6,510,000 B, 48 JS y 3 MiB.
- La transición histórica de EC-00000200 ya terminó con compromiso 0. Una incidencia distinta de reconciliación, de aparecer, requerirá evidencia por entidad, versión y cursor antes de solicitar reparación.

## Validación focalizada posterior

| Disponibilidad | Verificación |
| --- | --- |
| Segunda terminal | Reservar en Store, observar saldo de catálogo en dos terminales con cursores independientes, recargar, expirar/liberar, convertir y conciliar una vez. |
| Segundo actor | Acreditar diferencias de acceso de caja, devolución y visibilidad de reportes sin reutilizar snapshots del primer actor. |
| Local y Shadow | Comprobar exclusión de Mixto, independencia de autoridad financiera y preservación de compensación Shadow existente. |
| Respaldo y restauración autorizados | Validar respaldo autenticado y restauración en fixture autorizado con preservación de operaciones pendientes; ausencia de configuración es estado operativo. |
| Control de receta | Seleccionar un producto controlado válido, validar restricción de surtido y vigencia de lote, incluyendo la ruta de venta elegible. |
| Evidencia original FIN01 | Ejecutar la consulta soportada de recibo únicamente si aparecen las referencias autoritativas vinculadas. |


## Delta posterior a 8e9b57fd

El artefacto PR127 15685544064 registra 64 fallos compartidos y 4 exclusivos sin identidad semántica resuelta. Los cuatro contienen únicamente `STACK_TRACE_ERROR` y trazas de registro de Vitest. Las 20 repeticiones por lado pasaron. El fixture de Clientes ahora restablece las respuestas de una sola llamada entre casos, da una identidad estable al mock de sincronización de Caja y espera el aviso de pago confirmado tras el despacho. Las aserciones de autoridad, recuperación y efecto en Caja se preservan. El comparador permanece intacto. [Ejecución anterior](https://github.com/fdxruli/Lanzo-POS/actions/runs/47034740040)
