# SALES-HISTORY-RECEIPT-01 — smoke de Chromium sintético

Este harness recorre el componente real `SalesHistory` y el diálogo real del comprobante con una venta inventada y un resolver local en memoria. No autentica un actor, no escribe Dexie ni sustituye la validación Free Local offline o Pro Cloud.

## Reproducir

Desde la raíz del repositorio, inicia Vite en una terminal:

```sh
npm run dev -- --host 127.0.0.1
```

En otra terminal ejecuta:

```sh
node scripts/qa/sales-history-receipt-01/browser-smoke.mjs
```

El script abre `/scripts/qa/sales-history-receipt-01/harness.html`, usa Chromium con Playwright y actualiza capturas, PNG y `browser-smoke.json` en `docs/qa/evidence/sales-history-receipt-01/`. El servicio sintético no llama Cloud.

Para probar el precaché del build y reiniciar el shell sin el servidor:

```sh
npm run build
node scripts/qa/sales-history-receipt-01/pwa-offline-smoke.mjs
```

El segundo script arranca `vite preview` en el puerto 5180, instala el Service Worker, detiene el servidor y recarga Chromium offline. Solo acredita el shell PWA; no se atribuye autorización ni lectura de una venta Dexie a este entorno.
