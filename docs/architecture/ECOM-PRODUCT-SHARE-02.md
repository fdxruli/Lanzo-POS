# ECOM-PRODUCT-SHARE-02

## Causa y alcance

La migración de ECOM-PRODUCT-SHARE-01 rechazaba todos los productos cuando
`farmacia` aparecía en los rubros normalizados de la licencia. El rechazo vivía
en `private.ecommerce_product_share_eligible`, así que afectaba el catálogo
administrativo, el catálogo público y la RPC del enlace individual.

Esta corrección conserva la licencia PRO, las rutas, los UUID, los botones de
compartir, Open Graph y la revocación existentes. Sustituye únicamente la regla
por una decisión individual del producto.

## Política vigente

- Los negocios PRO sin farmacia conservan la elegibilidad de ECOM-PRODUCT-SHARE-01.
- En una farmacia o negocio mixto, la publicación debe ser `local_snapshot` y
  resolver un solo `pos_products.id` usando el mismo `license_id`. El producto
  original debe existir, estar activo y no eliminado.
- Se lee `metadata.pharmacy` actual directamente del producto de origen. La
  evaluación admite `kind = other` y `status = confirmed` aunque no tenga
  fracción; no reutiliza `getPharmacyClassification` para validar ese estado.
- `kind = other` no es autorización publicitaria. Cada producto de farmacia
  necesita una revisión explícita de publicidad para su ficha pública vigente.
  Un dispositivo administrador de la licencia puede confirmar o revocar esa
  revisión; Staff conserva las funciones de lectura y compartir que ya tenía,
  pero no puede dar ni revocar la revisión.
- Una revisión queda vinculada mediante un SHA-256 a la licencia, al origen, a
  la clasificación sanitaria actual y a nombre, descripción, categoría, precio,
  moneda, imagen y opciones publicados. Cambiar la clasificación o el estado del
  producto de origen revoca la revisión. Cambiar el contenido promocional o el
  vínculo al origen la deja pendiente de revisión y rota un nonce persistente.
  Así, restaurar el contenido A después de A → B → A no recupera la autorización
  anterior. Cambios ordinarios de stock y timestamps no rotan la revisión.
- Medicamentos OTC requieren clasificación confirmada en fracción V o VI,
  `requires_prescription = false`, `prescription_type = 'otc'`, y revisión
  publicitaria explícita. Los medicamentos de fracciones I–IV, los controlados,
  los antibióticos y los productos con receta o datos contradictorios permanecen
  bloqueados aunque alguien intente confirmar la revisión.
- Las clasificaciones ausentes o pendientes, los orígenes no verificables y
  los productos inactivos o de otra licencia se bloquean. Ninguna clasificación,
  metadata sanitaria, costo o identificador privado se añade a la proyección
  pública.

La autorización publicitaria es una declaración del dispositivo administrador
para compartir esa ficha mediante el enlace público individual; la plataforma
no consulta ni certifica permisos regulatorios externos. Cuando no se puede
acreditar elegibilidad y compatibilidad del canal, el producto sigue bloqueado.

## Consistencia y revocación

`private.ecommerce_product_share_eligible` sigue siendo la autoridad común para
el catálogo administrativo, `ecommerce_get_catalog_with_sharing` y
`ecommerce_get_public_product`. El sitio, la imagen Open Graph, copiar enlace y
WhatsApp continúan dependiendo de la respuesta vigente de la RPC individual.
Una revocación conserva una marca pendiente con un nonce nuevo, actualiza la
revisión del catálogo cuando el enlace estaba disponible y hace que la RPC deje
de devolver el producto y su metadata.

La señal se guarda en una tabla privada de revisión, no en la proyección pública
ni en los datos sanitarios del producto. Las actualizaciones de clasificación,
receta, activo o eliminación revocan el registro y cambian la revisión del
catálogo cuando había una ficha compartible. Los cambios visibles usan el
trigger existente de firma pública; la corrección solo incrementa la revisión
del catálogo cuando cambia el vínculo sin cambiar esa firma. Cambios de stock y
timestamps no escriben en la revisión promocional.

La proyección administrativa agrega `sharePromotionRevision`, un token opaco
formado con el nonce y el fingerprint vigente. Solo la RPC administrativa lo
devuelve; la proyección pública no incluye este token ni el estado o clasificación
sanitaria. Para confirmar, el dispositivo envía el token visto. El servidor
bloquea la publicación y el origen, recalcula el fingerprint y rechaza una
versión anterior con `ECOMMERCE_PRODUCT_SHARE_REVIEW_STALE`. La interfaz refresca
la lista y pide volver a revisar. Revocar rota el nonce sin requerir una versión
esperada.

## Migración y validación

La migración correctiva es
`supabase/migrations/20261215040000_ecom_product_share_02.sql`. No reescribe la
migración original ni cambia datos reales, licencias, POS, ventas, inventario,
dispensación o checkout.

La suite SQL
`supabase/tests/ecommerce_product_share_02_classification_test.sql` contiene
fixtures en memoria para artículos comerciales, OTC, receta, controlados,
antibióticos, clasificación desconocida y contradicciones. No inserta productos
reales. La migración todavía no se aplica en producción; el caso real de
Farmacia Muse QA queda para la validación productiva posterior.

`supabase/tests/ecommerce_product_share_02_r1_audit_fixture.sql` es una fixture
transaccional que hace rollback y cubre la comprobación compatible con
PostgreSQL 17, invalidación A → B → A, revisión desde dos dispositivos, cambio
sanitario, inactivación, stock, revocación manual y privacidad de la proyección.
Debe ejecutarse solo en una base PostgreSQL 17 aislada después de aplicar la
migración candidata. No se ejecutó contra producción ni en este entorno porque
no hay una instancia PostgreSQL local y la migración no está aplicada.
