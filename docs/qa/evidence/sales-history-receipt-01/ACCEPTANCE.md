# SALES-HISTORY-RECEIPT-01 — aceptación y evidencia

## Revalidación de #741 en edd853992bf7b31542df6dbe8d23bb99236d526e

**NO-GO funcional.** APP-BUG-018 sigue abierto. El presupuesto pasa. Faltan actores autorizados y dos negocios de QA Pro para validar Reports, mine/license, revocación y aislamiento. Falta operar el selector nativo de archivos y el diálogo de impresión en dispositivo.

### Presupuesto y regresiones

Los dos JSON de precaché de esta carpeta corresponden a esta revalidación. Con Node 24.22.3 y las mismas dependencias y variables sintéticas indicadas abajo se ejecutaron ambos perfiles con `npm run build` y auditorías postbuild.

| Perfil | BASE 9f195e88 | b15610ad | edd85399 | Margen hasta 6 675 000 B |
|---|---:|---:|---:|---:|
| PWA update | 6656789 | 6714435 | 6643593 | 31407 |
| POS boot | 6656714 | 6714360 | 6643518 | 31482 |

El incremento inicial de 57 646 B se concentraba en App.js (+54 246 B, incluye servicio y diálogo históricos), App.css (+3376 B) y otros JS (+24 B). El plugin de Rollup en scripts/admin-string-pool.mjs reutiliza literales repetidos del chunk App en builds sin sourcemap. Ahorra 70 842 B por perfil. Se mantienen 40 rutas, 32 JS de 48 y App de 2 846 231 B. La optimización afecta a todo App, por lo que se debe seguir probando el arranque y los flujos ajenos al historial.

- PASS en ambos perfiles con `LANZO_ADMIN_PWA_BUILD_REQUIRED=1 npx vitest run adminPwaArchitecture adminStartupPrecacheAudit tenantRuntimeRouter productCatalogQueryService productCatalogPagination --maxWorkers=2`. BASE 122 y un omitido por Store ausente. Candidata 123. Tras `npm run build:store` en árboles separados con ambas variables BUILD_REQUIRED activas, adminPwaArchitecture y adminLazyRouteRecoveryArchitecture pasaron 29/29 en ambos.
- RED en 9c2828697cbe5153c33b0909a3eb82f79d3b5e82 al copiar el test actual del servicio y envolver assertCurrent en Promise.resolve para admitir la antigua API síncrona. Los casos `blocks a payment breakdown` y `blocks sale-level totals` devolvían partial. `revalidates the durable sale status` resolvía tras cancelación. Estas correcciones ya estaban en b15610ad.
- GREEN con `npx vitest run historicalReceiptService HistoricalSaleReceiptDialog admin-string-pool` (43 de servicio y diálogo más 1 del plugin). Las pruebas adicionales del diálogo simulan el rechazo del servicio y comprueban los tres botones. ESLint focal sin errores.
- Los ocho workflows de edd85399 terminaron en success. [PR127](https://github.com/fdxruli/Lanzo-POS/actions/runs/51967320285) registró failure tanto en MAIN_OUTCOME como PR_OUTCOME, con fallos de exportación OSS en ambos. No se certifica la suite global íntegra ni la igualdad de todos los fallos por ese indicador.

### Free Local en Chromium

Desde la raíz, con Chromium y Playwright Python instalados, ejecutar `python scripts/qa/sales-history-receipt-01/free-offline.py dist` contra el build sintético PWA update. Alta y permisos simulados. Producto, apertura de Caja y venta por interfaz sin solicitar comprobante. Antes de recargar se retiran las rutas simuladas, se detiene el servidor y se desconecta Chromium. Se exige respuesta del service worker y una venta persistida.

PASS para la venta de Agua Muse por 15, efectivo recibido 20 y cambio 5. [PNG descargado](free-offline.png), [PDF del popup en headless](free-print.pdf) y [huellas antes y después](free-offline.json). Los 36 almacenes del tenant conservaron contenido y conteos. Cero escrituras instrumentadas y cero solicitudes comerciales observadas. Hubo intentos offline de lectura del dashboard en cuatro rutas también observadas en el control de ventana en blanco. No se afirma silencio de red. La primera prueba falló al mantener respuestas simuladas de perfil tras desconectar (dos put en company). Al retirar esas rutas desaparecieron los put. El control distingue tipos de llamadas, no garantiza frecuencias idénticas.

---

## Registro anterior de dff3171 (resultados históricos, reemplazados arriba donde corresponda)


## Base y alcance

- BASE inicial conocida: `fc5a0ec2cdf02c273dd1eced70f8448da670d285`. `origin/main` incorporó #740, #739 y #742; la BASE vigente/revalidada es `9f195e8850290889eaa845f7fe7cf3f7dfb975e7`.
- PR #741, rama `feat/sales-history-receipt-01`; el commit existente de la feature se rebasó sin conflicto sobre la BASE vigente. La corrección de código evaluada quedó publicada en `dff3171cf681428808ffde35028fbe55f773db83`; la base anterior al fix era `3523b047ab7249b125805d8a1b11d7141fc7ba11`.
- Entorno local: Node `v24.22.3`, npm `11.19.1`, dependencias del lockfile, Chromium headless. BASE y candidata se probaron desde checkouts aislados.
- Fixtures, nombres, importes, negocios y actores usados aquí son sintéticos. No se consultaron datos productivos ni se modificaron SQL, RPC, políticas o datos remotos.
- El PR permanece en borrador. APP-BUG-018 no se marca resuelto en producción.

## Resultados reproducibles

| Criterio | Estado | Comando / evidencia | Resultado y límite |
|---|---|---|---|
| Contrato histórico: pagos, crédito, monedero, partidas, contradicciones | PASS focal | `npx vitest run src/services/reports/__tests__/historicalReceiptService.test.js src/components/dashboard/__tests__/HistoricalSaleReceiptDialog.test.jsx --maxWorkers=2` | 2 archivos, 38 pruebas pasaron en la última corrida. Incluye conciliación de pago, cambio, mixto $15/$12/$3, crédito, descuentos, cantidad fraccionaria, contradicción de líneas, rechazo de exportación y no etiquetar como fallido un share ya completado. |
| Contexto y revalidación same-sale | PASS automatizado | Los mismos tests focales; fixtures de repositorio local/Cloud y runtime | Prueba selección, cambio de generación A→B→A, relectura con alcance autorizado, estado/contenido alterado y descarte del PNG. No equivale a carrera real entre terminales Pro. |
| ESLint focal | PASS | `npx eslint src/pages/DashboardPage.jsx src/components/dashboard/SalesHistory.jsx src/components/dashboard/HistoricalSaleReceiptDialog.jsx src/services/auth/salesPermissionPolicy.js src/services/reports/historicalReceiptService.js src/services/reports/reportsMapper.js src/services/customerMessaging/imageRenderer.js src/services/customerMessaging/imageShare.js src/components/dashboard/__tests__/SalesHistory.ecommerceReference.test.jsx src/components/dashboard/__tests__/HistoricalSaleReceiptDialog.test.jsx src/services/reports/__tests__/historicalReceiptService.test.js src/services/customerMessaging/__tests__/imageRenderer.test.js src/services/customerMessaging/__tests__/imageShare.test.js` | Sin errores focales. No se alteró el motor de checkout. |
| Build Free/PWA, entorno POS boot | PASS build; FAIL presupuesto | `env VITE_SUPABASE_URL=https://qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa LANZO_ADMIN_PWA_BUILD_REQUIRED=1 npm run build` | Vite y postbuild terminaron; 30 recursos de inicio y 0 recursos de ruta Local core, 4 recursos del bot y 29 dependencias estáticas. El test de arquitectura falla en el presupuesto de precaché, registrado abajo. |
| Build Free/PWA, entorno PWA update | PASS build; FAIL presupuesto | `env VITE_SUPABASE_URL=https://update-qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-update-qa-public-key npm run build` | Vite y auditorías postbuild completaron. El archivo generado se mide con el mismo test oficial y extractor de `sw.js`. |
| Build Store | PASS | `npm run build:store` | Compiló 1,873 módulos. No se desplegó. Smoke de Store con actor/tenant QA real sigue pendiente. |
| Browser Store | BLOCKED / no ejecutado | No hay ruta de smoke de Store en los workflows disponibles ni tenant de tienda QA autorizado | El build de Store pasó; no se declara recorrido Chromium del Store. |
| Inventario de precaché BASE/candidata | FAIL criterio | `node scripts/qa/sales-history-receipt-01/precache-audit.mjs /workspace/.qa-sales-history-current-base/dist dist docs/qa/evidence/sales-history-receipt-01/precache-comparison.json 9f195e8850290889eaa845f7fe7cf3f7dfb975e7` | Con el entorno exacto de PWA update: BASE 40 URL, 32 JS, **6,656,789 B**; candidata final 40 URL, 32 JS, **6,714,435 B**. Delta total **+57,646 B**, delta JS **+54,270 B**. Límite **6,675,000 B**; margen BASE **+18,211 B**; candidata **39,435 B por encima**. Mismos nombres lógicos de recursos. No se subió el límite ni se retiró una ruta del precaché. |
| Inventario POS boot | FAIL criterio | `node scripts/qa/sales-history-receipt-01/precache-audit.mjs /workspace/.qa-sales-history-current-base/dist dist docs/qa/evidence/sales-history-receipt-01/precache-comparison-pos-boot.json 9f195e8850290889eaa845f7fe7cf3f7dfb975e7` | BASE 6,656,714 B; candidata final 6,714,360 B; delta +57,646 B; exceso 39,360 B. Misma cantidad de URL y JS. Se construyó BASE y candidata con `https://qa.invalid`, `synthetic-qa` y `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`. |
| Test oficial PWA | FAIL | `LANZO_ADMIN_PWA_BUILD_REQUIRED=1 npx vitest run src/architecture/__tests__/adminPwaArchitecture.test.js --maxWorkers=1` | 24 tests: 23 pasaron y `keeps the reviewed administrative offline precache within the legacy production envelope` falló: 6,714,435 esperado ≤ 6,675,000. Mayor JS: `assets/App-d5XRVvuy.js`, 2,917,073 B; queda 228,655 B bajo el límite Workbox individual de 3 MiB. |
| Unit tests PWA updater/persistencia | PASS | Comando exacto de `.github/workflows/pwa-update-validation.yml`: `npx vitest run src/pwa/__tests__ src/store/slices/createPWASlice.test.js src/components/common/UpdatePrompt.test.jsx src/components/common/UpdateControls.test.jsx src/components/common/__tests__/PosApplicationBootstrap.coldAppImport.test.jsx src/services/sync/__tests__/posSyncOrchestrator.lifecycle.test.js src/architecture/__tests__/vercelPrebuiltDeployment.test.js src/services/financial/__tests__ src/services/db/__tests__/databaseSchemaRegistration.test.js --maxWorkers=3` | 34 archivos, 423 tests pasaron. La corrida es local; los checks remotos deben ejecutarse sobre el SHA final publicado. |
| Pruebas focales POS boot | FAIL presupuesto; resto PASS | `env VITE_SUPABASE_URL=https://qa.invalid VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa LANZO_ADMIN_PWA_BUILD_REQUIRED=1 npm test -- --run adminPwaArchitecture adminStartupPrecacheAudit tenantRuntimeRouter productCatalogQueryService productCatalogPagination --maxWorkers=2` | 5 archivos, 122 tests pasaron y el único fallo es el presupuesto oficial (6,714,360 B > 6,675,000 B). |
| POS frío en desarrollo y producción/offline | PASS sintético | `python scripts/pos-boot-qa.py`; `python scripts/pos-boot-qa.py --preview --port 4182` | Chromium pasó catalog-first y boot normal en dev. En preview encontró 40 URLs precacheadas; con servidor offline abrió el login desde SW y respondió el chunk `usePosCatalogStore` desde caché. No consulta venta Dexie ni abre el recibo. |
| Regresión focal de mensajería existente | FAIL preexistente reproducido en BASE y candidata | `npx vitest run src/services/sales/__tests__/receiptWhatsApp.ecommerce.test.js --maxWorkers=1` en ambos checkouts | 6 de 7 tests fallaron de manera idéntica en BASE y candidata (el mock de mensajería no recibe la llamada). El diff no toca `receiptWhatsApp` ni el checkout; se conserva como fallo preexistente, sin modificar ni ocultar asserts. |
| UI Chromium, PNG e impresión | PASS sintético | `node scripts/qa/sales-history-receipt-01/browser-smoke.mjs`; `browser-smoke.json`, PNG y capturas | Expansión, preview, 18 partidas, layout 320/375/1024/1280, temas claro/oscuro, print document aislado y fallback de compartir. PNG válido de 1080×4332 y 972,693 B; total `$182.50` y última partida visibles. No usa Dexie ni actor autenticado. |
| Shell PWA sin servidor | PASS limitado | `node scripts/qa/sales-history-receipt-01/pwa-offline-smoke.mjs`; `offline-shell-smoke.json` y captura | Chromium instaló SW/caché, se detuvo el servidor y se recargó offline sin errores JS. Verifica shell administrativo/preparación; no acredita recuperar una venta desde Dexie offline. |
| PWA update en Chromium (Service Worker y caché) | PASS sintético | `UPDATE_QA_PLAYWRIGHT=/opt/codex/runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs UPDATE_QA_CHROMIUM=/usr/bin/chromium UPDATE_QA_OUTPUT=/workspace/shared/sales-history-receipt-01-update-browser UPDATE_QA_BASELINE_REF=9f195e8850290889eaa845f7fe7cf3f7dfb975e7 UPDATE_QA_CANDIDATE_REF=dff3171cf681428808ffde35028fbe55f773db83 node scripts/qa/pwa-updates/browser.mjs`; `pwa-update-browser.json` y tres capturas | BASE `9f195e8` → candidata `dff3171`: guardas de checkout protegido y escritura IndexedDB, cierre/reapertura A→B, espera de otra pestaña, preservación de sesión/fixture y shell offline: PASS. El flujo no aplicó la actualización desde caché offline y no probó instalación Android. |
| Free Local durable offline con venta Dexie | BLOCKED | Requiere instalación Free aislada, actor autorizado y fixture durable sintético | No hay actor ni base Dexie autorizados disponibles en este entorno. El smoke de shell no cubre ese recorrido. |
| Pro Cloud: mine/license, Reports, segregación, red y estado vigente | BLOCKED | Requiere tenant QA aislado y registros/actores sintéticos | No se certifican RPC vigente, RLS, Staff sin Reports, aislamiento entre negocios ni revocación real. El frontend solo vuelve a usar el repositorio final autorizado con el scope vigente y rechaza caché para emisión. |
| Share nativo / Guardar como PDF | BLOCKED manual | Chromium del entorno no expone Web Share de archivo ni diálogo nativo de impresión | Se probó el fallback de descarga y documento de impresión aislado. Menú nativo y Guardar como PDF requieren una plataforma compatible. |
| Inmutabilidad financiera end-to-end | BLOCKED integral | Fixtures focales e inspección de llamadas del adaptador | El recorrido no importa escritores comerciales y sus pruebas usan repositorios de solo lectura. Falta instrumentar una instalación real y comparar persistencia antes/después de ventas, pagos, ingresos, stock, Caja, deuda, wallet, outbox y colas. |

## Comparación global BASE/candidata

Comando idéntico en worktrees aislados, Node `v24.22.3`, npm `11.19.1`, dependencias ya instaladas:

```sh
npm run test:ci -- --reporter=json --outputFile=/workspace/shared/sales-history-receipt-01-main-9f195e8-vitest.json
npm run test:ci -- --reporter=json --outputFile=/workspace/shared/sales-history-receipt-01-candidate-dff3171-vitest.json
```

| Checkout | Suites (total / pasaron / fallaron) | Tests (total / pasaron / fallaron / pendientes) |
|---|---:|---:|
| BASE actual `9f195e8850290889eaa845f7fe7cf3f7dfb975e7` | 2,030 / 1,993 / 37 | 11,369 / 11,271 / 45 / 53 |
| Candidata `dff3171cf681428808ffde35028fbe55f773db83` | 2,036 / 1,999 / 37 | 11,413 / 11,316 / 45 / 52 |

El análisis normalizado comparte **24 rutas de fallo con los mismos nombres de aserción**. BASE falla solo en `publicBuildArchitecture.test.js`; candidata falla solo en `adminPwaArchitecture.test.js`, por el presupuesto de 6,675,000 B. No hay fallos globales nuevos en recibos: las 44 pruebas añadidas en 6 suites aumentan el total de PASS y no aumentan la cuenta de fallos. GitHub `PR127 Global Comparison` (run 2500) terminó con éxito como comparador: ejecutó ambas suites, validó evidencia enfocada para fallos solo candidatos y publicó un artefacto. Los procesos globales de BASE y PR terminaron con fallo; no se informa como PASS global.
## Evidencia sintética

- `browser-smoke.json`, `offline-shell-smoke.json`, `pwa-update-browser.json` y los dos JSON de precaché resumen resultados reproducibles.
- `desktop-light-1280.png`, `mobile-320-light.png`, `mobile-375-dark.png`, `tablet-1024-light.png`, `offline-shell-desktop-1280.png` y las tres capturas `pwa-update-mobile-*.png` documentan UI/shell/update.
- `comprobante-sintetico-18-partidas.png` contiene solo datos inventados.
- `precache-comparison.json` (PWA update) y `precache-comparison-pos-boot.json` incluyen las 40 URL y bytes exactos de BASE y candidata. Las 40 rutas lógicas se mantienen. La auditoría usa el extractor oficial de `adminPwaArchitecture.test.js` y falla si encuentra URL duplicadas.
- Los reportes JSON de la suite global quedan en `/workspace/shared/`, fuera del repositorio. La ruta `incidentLab.test.jsx` pasó 24/24 al repetirse aislada en ambos checkouts.

## Dictamen

**NO-GO para READY funcional completo.** La corrección local de pagos, partidas y carrera de estado pasa sus pruebas focales, pero el presupuesto PWA obligatorio falla por 39,435 B y quedan bloqueados los recorridos Free Local real, Pro aislado, la prueba integral de inmutabilidad y la UI nativa. Mantener PR #741 en borrador y APP-BUG-018 abierto hasta resolver presupuesto y completar la validación QA autorizada.
