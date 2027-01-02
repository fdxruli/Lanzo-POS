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

`npm run build` terminó correctamente en 6m41s y ejecutó los postbuild existentes. El build de esta sesión no recibió las variables sintéticas del workflow PWA. `dist/sw.js` contiene 48 URLs únicas, 3,940,844 bytes precacheados, 39 archivos JavaScript y un máximo JavaScript de 1,006,686 bytes. La prueba `adminPwaArchitecture` junto con `adminLazyRouteRecoveryArchitecture` tuvo 28 PASS, 1 SKIP y 1 FAIL: el test que espera chunks JavaScript y CSS separados de Supplier no los encontró en esta salida; el worker sí se emitió. Este bloque no tocó configuración ni presupuesto PWA. La cifra no se presenta como comparación BASE/candidata porque esta ejecución carece del perfil sintético requerido para esa comparación.

## Límites

La reproducción usa las funciones montadas por el diagnóstico con los lotes sintéticos del escenario. No ejecuta una sincronización Pro completa ni modifica registros de QA. La ruta Cloud se beneficia del mismo cálculo cuando el producto y sus lotes acreditados están en la proyección local. Una aceptación integral Pro/Cloud permanece fuera de esta prueba focal.
