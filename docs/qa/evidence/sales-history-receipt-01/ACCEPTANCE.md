# SALES-HISTORY-RECEIPT-01 — evidencia y aceptación

## Base y alcance

- `origin/main` observado: `fc5a0ec2cdf02c273dd1eced70f8448da670d285`.
- Rama candidata: `feat/sales-history-receipt-01`, creada directamente desde la BASE indicada.
- Node `v24.22.3`, npm `11.19.1`, Chromium headless del entorno y dependencias del lockfile ya instaladas.
- Se usaron ventas y perfiles sintéticos. No se consultaron datos productivos, no se escribieron filas remotas y no se modificaron contratos SQL/RPC.

## Resultados

| Criterio | Estado | Comando / evidencia | Resultado y límite |
|---|---|---|---|
| Modelo histórico, contratos y autorización | PASS focal | `npx vitest run src/components/dashboard/__tests__/SalesHistory.ecommerceReference.test.jsx src/components/dashboard/__tests__/HistoricalSaleReceiptDialog.test.jsx src/services/customerMessaging/__tests__/imageRenderer.test.js src/services/customerMessaging/__tests__/imageShare.test.js src/services/reports/__tests__/historicalReceiptService.test.js src/services/reports/__tests__/reportsMapper.salesFinalHistory.test.js --maxWorkers=2` | 6 archivos, 79 pruebas pasaron. Incluye total/pagos/monedero, crédito inicial, referencias técnicas, split child, stale Cloud, Reports revocado y carreras de contexto probadas por servicio/UI. No reemplaza una sesión real ni los recorridos completos de la matriz de QA. |
| ESLint focal | PASS | `npx eslint src/pages/DashboardPage.jsx src/components/dashboard/SalesHistory.jsx src/components/dashboard/HistoricalSaleReceiptDialog.jsx src/services/auth/salesPermissionPolicy.js src/services/reports/historicalReceiptService.js src/services/reports/reportsMapper.js src/services/customerMessaging/imageRenderer.js src/services/customerMessaging/imageShare.js src/components/dashboard/__tests__/SalesHistory.ecommerceReference.test.jsx src/components/dashboard/__tests__/HistoricalSaleReceiptDialog.test.jsx src/services/reports/__tests__/historicalReceiptService.test.js src/services/customerMessaging/__tests__/imageRenderer.test.js src/services/customerMessaging/__tests__/imageShare.test.js` | Sin errores focales. |
| Build Free/PWA y auditorías | PASS | `npm run build` | Vite completó; `postbuild` verificó 28 recursos de inicio y 5 recursos/29 dependencias estáticas del bot. Se conservaron advertencias de imports dinámicos existentes y globs de precaché que no encuentran archivos. |
| Build Store | PASS | `npm run build:store` | 1,873 módulos transformados y build completado. No se desplegó. Smoke funcional de Store pendiente. |
| Precaché BASE vs candidata | PASS presupuesto | `node scripts/qa/sales-history-receipt-01/precache-audit.mjs /tmp/lanzo-pos-base-final/dist dist docs/qa/evidence/sales-history-receipt-01/precache-comparison.json` | BASE: 46 entradas, 3,893,880 bytes, 38 JS / 2,963,028 bytes. Candidata: 45 entradas, 3,901,724 bytes, 37 JS / 2,967,496 bytes. Delta total `+7,844 bytes`; JS `+4,468 bytes`. No se elevó `maximumFileSizeToCacheInBytes` (3 MiB) ni `chunkSizeWarningLimit` (1000 kB). El mayor JS fue `assets/useAppStore-DhK-bOM1.js` (BASE), 1,024,586 bytes, y `assets/useAppStore-BpKVPjzV.js` (candidata), 1,024,629 bytes (`+43`). |
| Presupuesto PWA | PASS | `precache-comparison.json` | Contra 6,675,000 bytes: candidata 3,901,724; margen 2,773,276 bytes. Frente al máximo de archivo Workbox 3,145,728 bytes: el mayor JS candidato conserva 2,121,099 bytes de margen. El umbral de aviso Vite de 1000 kB equivale a 1,024,000 bytes: el chunk mayor lo excede por 629 bytes; BASE ya lo excedía por 586 bytes. |
| Interfaz real Chromium, PNG y print document | PASS sintético | `node scripts/qa/sales-history-receipt-01/browser-smoke.mjs`; `browser-smoke.json` y capturas de escritorio/móvil/tablet | Recorre `SalesHistory` y el diálogo reales con una venta en memoria: expansión, preview, contenido de 18 partidas, print popup aislado, fallback de compartir y tamaños 320/375/1024/1280. La descarga verificó firma PNG, 1080×4332 y 972,693 bytes; total $182.50 y última partida presentes en el documento de impresión. El smoke no usa Dexie ni actor autenticado. |
| PWA con servidor detenido | PASS shell | `node scripts/qa/sales-history-receipt-01/pwa-offline-smoke.mjs`; `offline-shell-smoke.json` | Chromium instaló el precaché, detuvo el servidor de preview y recargó offline sin errores JS. Se verificó el shell/preparación administrativa; no una venta real ni el diálogo desde Dexie. |
| Recorrido Free Local offline con venta Dexie | BLOCKED | Requiere instalación Free aislada con actor autorizado y venta sintética durable | Sin actor ni datos Dexie autorizados disponibles en este entorno. La prueba de shell no acredita este criterio. |
| Pro Cloud QA: mine/license, segregación, fallos de red | BLOCKED | requiere tenant QA aislado con registros y actores sintéticos | No se certifica RPC vigente, aislamiento entre negocios ni respuesta real de Staff sin Reports. La ruta solo usa `reportsRepository.getSalesFinalHistory` con scope vigente y rechazo de caché para exportación. |
| Compartición nativa / Guardar como PDF | BLOCKED manual | Chromium disponible en este entorno no expuso Web Share de archivos ni el diálogo nativo de impresión | Fallback manual de descarga y documento de impresión aislado sí se verificaron. Falta ejecutar gesto nativo en plataforma compatible y revisar Guardar como PDF. |
| Inmutabilidad durable end-to-end y cero escrituras comerciales | PASS de frontera focal; BLOCKED end-to-end | pruebas del adaptador inyectan solo repositorios de lectura y no llaman escritor; diff de dependencia del servicio | No se ejecutó comparación integral antes/después de Dexie de ventas/pagos/ingresos/stock/Caja/deuda/monedero/outbox/colas. Tampoco se instrumentó una instalación real; no se certifica el criterio H completo. |
| Suite global BASE/CANDIDATE | FAIL global, fallas intermitentes fuera del diff | comando y comparación en sección siguiente | La candidata tuvo más fallas globales en una corrida. Las seis suites solo fallidas en candidata pasaron aisladas con un worker (83 pruebas); se registran como inestabilidad de orden/contención, no como PASS global. Ningún test file modificado falló. |
| Smoke POS/Store y regresiones de sesión real | BLOCKED | no hay tenant/actor QA disponible | No se certifican checkout real, outbox, Store en navegador ni todas las variantes de rubro/dispositivo. |

## Suite global

BASE y candidata se ejecutaron desde checkouts separados, con el mismo Node `v24.22.3`, npm `11.19.1`, dependencias instaladas, builds Free/Store y comando:

```sh
npm run test:ci -- --reporter=json --outputFile=/tmp/lanzo-pos-base-final-built-vitest.json
npm run test:ci -- --reporter=json --outputFile=/tmp/lanzo-pos-candidate-final-built-vitest.json
```

| Entorno | Suites (total/pasaron/fallaron) | Pruebas (total/pasaron/fallaron/pendientes) |
|---|---:|---:|
| BASE `fc5a0ec2cdf02c273dd1eced70f8448da670d285` | 2,029 / 1,994 / 35 | 11,345 / 11,249 / 44 / 52 |
| Candidata | 2,035 / 1,988 / 47 | 11,373 / 11,268 / 53 / 52 |

Las 24 rutas de test fallidas comunes conservaron exactamente los mismos nombres de aserción fallida en ambos JSON. La suite global de BASE ya tiene fallas de Node/Deno recolectadas como Vitest, dependencias ausentes, pruebas de arquitectura pública con layout de artefactos incompleto y fallas existentes de Caja, órdenes, navegación móvil, rentabilidad, mensajería y F01-2.

En una corrida candidata fallaron además seis rutas ajenas al diff: `SetupModal.onboarding.test.jsx` (2), `TablesView.multiDevice.test.jsx` (1), `ecommercePublishedStockAlertImportOrder.test.js` (2), `productCatalogPagination.indexeddb.test.js` (1), `CajaStaffAuditPanel.progressiveDisclosure.test.jsx` (1) y `PharmacyProductStage1.test.jsx` (2). El comando aislado `npx vitest run` sobre esos seis archivos con `--maxWorkers=1` pasó: 6 archivos, 83 pruebas. Por ello se clasifican como intermitentes/de orden o contención en la corrida global; siguen impidiendo declarar CI global PASS. Las seis suites nuevas/cambiadas del feature pasaron en la corrida candidata. El JSON de ambas corridas se mantuvo en `/tmp`, fuera del repositorio.

## Evidencia sintética

- `browser-smoke.json` y `offline-shell-smoke.json` resumen los recorridos automatizados.
- `desktop-light-1280.png`, `mobile-320-light.png`, `mobile-375-dark.png` y `tablet-1024-light.png` muestran tamaños/temas.
- `comprobante-sintetico-18-partidas.png` es un PNG informativo generado desde datos inventados.
- `offline-shell-desktop-1280.png` documenta el arranque con el servidor detenido.
- `precache-comparison.json` contiene todos los archivos/bytes de ambas listas, hashes implícitos en nombres de chunks y deltas. `reportsRepository.js` ya no es un chunk separado en candidata; su código está incluido en el chunk `App` precacheado (confirmado buscando `getSalesFinalHistory` en `dist/assets/App-*.js`). No se retiró una ruta del patrón de precaché.

## Dictamen actual

**GO CONDICIONADO para revisión técnica del código; no READY funcional completo.** APP-BUG-018 permanece abierto en producción. Para elevar el dictamen faltan el recorrido Free Local con Dexie offline, QA Pro aislada con autorización/segregación reales, inmutabilidad end-to-end, menú nativo de compartir/impresión, smoke POS/Store y estabilizar/repetir la suite global, que tuvo seis rutas intermitentes solo en la corrida candidata aunque pasaron aisladas.
