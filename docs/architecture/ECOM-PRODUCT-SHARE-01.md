# ECOM-PRODUCT-SHARE-01

## Contrato

Los enlaces canónicos usan `/{slug}/producto/{publishedProductId}` y un UUID de
`ecommerce_published_products`. El cliente público obtiene el producto mediante
`ecommerce_get_public_product`; no pagina el catálogo para resolver el enlace.
El RPC vuelve a validar portal, licencia, publicación, eliminación, límite de
productos, compatibilidad, configuración pública y entitlement. Su respuesta
reutiliza `ecommerce_product_public_jsonb`, así que el enlace no publica campos
administrativos. Un producto agotado puede consultarse; las reglas existentes
del catálogo y del checkout impiden pedirlo.

## Entitlement

`ecommerce_product_sharing` forma parte de los features de `free_trial` y
`pro_monthly`. `private.ecommerce_product_sharing_enabled` requiere el estado
canónico de licencia activo o en gracia, el plan PRO, el feature efectivo y el
interruptor global `private.ecommerce_feature_controls`. Un override de licencia
puede deshabilitar PRO; nunca puede habilitar Free o una licencia legacy. La
actualización de snapshots existente sincroniza el nuevo feature en cambios de
plan y permite restaurarlo al reactivar PRO.

La proyección de farmacia no incluye una clasificación regulatoria pública y
autoritativa para promoción. Por ese motivo, los productos de rubros que
incluyan `farmacia` quedan excluidos de estos enlaces hasta disponer de ese
dato.

## Vistas previas y cliente

El HTML inicial contiene metadata Open Graph y Twitter específica del producto.
Tanto el HTML por producto como `/api/og/product` responden `no-store`; cada GET
o HEAD vuelve a consultar portal y producto. El parámetro `rv` sólo cambia con
el contenido público y no concede autorización. El renderer produce 1200 × 630,
reutiliza `@vercel/og` y el cargador seguro de imágenes públicas, y nunca hace
fetch a una imagen externa arbitraria.

La app abre el detalle o el configurador existentes al navegar directamente,
refrescar o cambiar el historial. La tarjeta del producto se incorpora al
catálogo sólo si su revisión coincide con la revisión revalidada. El botón de
compartir usa el producto guardado, con Web Share, WhatsApp y copia de enlace.
Los cambios sin guardar del modal administrativo no forman parte del enlace.
Carrito, pedido, inventario y checkout conservan sus RPC y reglas actuales.

## Publicación y validación

El build futuro del Store incluye `/api/og/product`, `/api/og/store` y
`/api/store-page`. Esta entrega no despliega, no publica el build, no aplica la
migración y no altera pedidos ni datos de producción. Antes de activar la
migración en una entrega autorizada, Muse debe revisar estos escenarios:

- PRO activo y en gracia: abrir el enlace de un producto simple y uno configurable;
  verificar detalle/configurador, precio actual y agregado al carrito.
- Refrescar y usar atrás/adelante; probar un producto que no aparezca en la
  primera página del catálogo.
- PRO vencido, suspendido y Free: el enlace muestra el catálogo sin datos del
  producto ni un mensaje de venta PRO al cliente final.
- Producto agotado, despublicado, eliminado y fuera del límite; verificar que
  sólo el producto agotado siga siendo consultable y que no permita pedirlo.
- Copiar enlace, abrir WhatsApp y compartir con la hoja nativa disponible;
  comprobar que las vistas previas reflejan cambios de nombre, imagen y precio.
- Verificar que los botones administrativos aparecen sólo para productos
  publicados elegibles y no incorporan ediciones sin guardar.
