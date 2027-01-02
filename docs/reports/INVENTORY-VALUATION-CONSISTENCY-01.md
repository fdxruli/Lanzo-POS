# INVENTORY-VALUATION-CONSISTENCY-01

Base auditada: `7d6f1fe7e4bc52fe10f49740998e639daee6167a`.

## Alcance

`Capital detenido` para productos con lotes se calcula desde el stock de los lotes activos y el costo unitario acreditado de cada lote. El costo ponderado de catálogo sigue disponible como referencia comercial y no se cambia. El COGS de las ventas continúa leyendo el costo histórico de las partidas vendidas.

La valoración se marca incompleta cuando el stock agregado no concuerda con los lotes activos, falta costo de un lote con existencias, la asignación de comprometido no puede verificarse o los valores son inválidos. Lotes archivados, inactivos y eliminados no se consideran existencias activas. El inventario vencido que sigue físicamente activo conserva su valor de existencias y el diagnóstico de caducidad sigue presentándolo como riesgo.

## Regresión

En `src/services/diagnostics/__tests__/diagnosticCalculations.test.js`:

- RED reprodujo el capital erróneo de `$118.75` al quedar cinco unidades de A de `$20` mientras el producto conserva el promedio padre de `$23.75`.
- GREEN verifica `$190` al recibir A y B, `$100` al agotar B, `$80` al vender una unidad de A y `$100` al restituirla.
- Los casos de stock inconsistente, costo faltante y compromiso sin asignación quedan incompletos.
- Se prueban lotes archivados y lotes que representan variantes.
- El control histórico de ventas mantiene COGS `$90` y utilidad `$30`.

Validación focal en Node 24: `diagnosticCalculations` e `inventoryEntryService`, 43 pruebas aprobadas; el caso adicional de compatibilidad `hasBatches` aprobó 12 pruebas en `diagnosticCalculations`. RED reprodujo `$118.75`. ESLint focal y `git diff --check` aprobaron.

El recorrido desechable Chromium/Dexie con los escritores locales efectivos confirmó la proyección de capital en secuencia: `$190` recibido, `$130` después de la venta de dos piezas B, `$100` al agotar B, `$80` después de vender una pieza A y `$100` después de cancelar/restaurar esa venta. Al final, COGS `$90`, utilidad `$30`, lote A `5`, lote B `0`. Las filas sintéticas de lote incluyeron `committedStock: 0`, que es evidencia necesaria para distinguir una asignación completa de un producto/lote incompleto.

La build integral con el perfil de CI (`VITE_SUPABASE_URL`, clave sintética y `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`) terminó correctamente en 6m01s. Los postbuild verificaron 32 assets de startup, cero rutas Local faltantes y 30 dependencias Bot offline. Chromium real, vía `scripts/pos-boot-qa.py --preview`, pasó el arranque, control del worker, navegación offline y carga offline del módulo y CSS de cierre.

La comparación usa el SHA BASE y el HEAD integral con el mismo perfil. BASE precacheó 44 URLs y 6,708,600 bytes (6,551.37 KiB); la candidata precacheó 44 URLs y 6,721,970 bytes (6,564.42 KiB): incremento de 13,370 bytes (0.20%). Ambas salidas tienen 77 archivos JavaScript. El mayor JS subió de 2,895,646 a 2,906,941 bytes. Las dos builds muestran la advertencia existente del chunk grande `App`; el cambio no amplió límites. Ambos postbuild pasaron con los mismos avisos de globs opcionales sin coincidencias.

## Límites

La reproducción usa las funciones montadas por el diagnóstico con los lotes sintéticos del escenario. No ejecuta una sincronización Pro completa ni modifica registros de QA. La ruta Cloud se beneficia del mismo cálculo cuando el producto y sus lotes acreditados están en la proyección local. No se completó la aceptación financiera Pro autenticada en Chromium.
