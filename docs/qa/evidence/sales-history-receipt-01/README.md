# Evidencia sintética — SALES-HISTORY-RECEIPT-01

Todo el contenido de esta carpeta usa `Abarrotes Muse — DEMO`, folios `POS-DEMO-108`/`FIN-DEMO-108` y productos sintéticos. No contiene datos de producción ni se conectó a Supabase.

## Recibo PNG

`comprobante-sintetico-18-partidas.png` se descargó desde el botón real del diálogo en Chromium. El archivo es PNG RGBA de 1080×4332 y 972,693 bytes. La revisión visual confirma partidas 1–18, total $182.50, efectivo aplicado $100.00, tarjeta $82.50, fecha original, dos folios etiquetados y aviso de zona horaria actual. El PNG se generó completo, sin recorte.

## Chromium

`browser-smoke.json` registra un recorrido en Chromium por el detalle real de `SalesHistory`, el modal y el motor de imagen, con un resolver Free Local sintético en memoria:

- 1280×900 claro, 1024×768 claro, 375×812 oscuro y 320×900 claro.
- Ancho de documento igual al viewport en todos los tamaños; `scrollWidth` del diálogo igual a su ancho visible.
- Impresión: el popup contiene solo el documento del recibo, el total original y la partida 18; no incluye controles del dashboard.
- Compartir: el navegador declara no disponible el share de archivos y la UI ofrece descarga manual. No ocurrió una descarga automática al pulsar Compartir.
- Errores de página: ninguno.

El recorrido abre Ventas → Historial, expande la venta, pulsa “Ver comprobante”, cambia filtros visuales de tema, imprime el documento aislado y solicita compartir. El harness reproducible está en [sales-history-receipt-01](../../../../scripts/qa/sales-history-receipt-01/README.md).

En la sesión Chromium interactiva el botón Imprimir abrió el documento aislado. El Chromium de esta sesión no mostró el diálogo nativo de impresión/Guardar como PDF. La impresión nativa y el destino Web Share quedan para validación manual en un navegador que los exponga. El recorrido usa un resolver sintético: no cubre la autoridad real, Dexie, un tenant Cloud ni el arranque PWA offline; esos recorridos siguen pendientes.


## PWA update

`pwa-update-browser.json` y `pwa-update-mobile-update.png`, `pwa-update-mobile-current.png`, `pwa-update-mobile-offline.png` registran el flujo sintético BASE `9f195e8` → candidata `dff3171` en Chromium con Service Worker y caché reales. Pasaron las guardas de checkout/escrituras, la preservación de sesión y datos, la recuperación al cerrar clientes A, la espera de otra pestaña y la navegación shell offline. El flujo no aplicó desde caché offline ni valida una instalación Android. El actor, negocio y filas de IndexedDB son fixtures inventados.
