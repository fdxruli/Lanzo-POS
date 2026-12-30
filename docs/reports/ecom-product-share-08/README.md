# ECOM-PRODUCT-SHARE-08: evidencia visual

Los cuatro PNG se renderizaron con `@vercel/og` a 1080 × 1920. Usan los datos de prueba existentes en `store/tests/social-preview/productStatusEndpoint.test.js` y fotografías sintéticas para revisar proporciones; no son imágenes de Farmacia Muse ni fotografías reales de QA.

El checkout no contiene las fotografías de QA de Muse. Estos PNG permiten revisar encuadre, contraste del marco, jerarquía y composición. El QA final debe sustituirlos por los cuatro productos reales de Muse.

- [Fotografía cuadrada](./square-photo.png)
- [Fotografía vertical](./portrait-photo.png)
- [Fotografía horizontal](./landscape-photo.png)
- [Sin fotografía](./no-photo.png)

## Decisiones visuales

- Sin fotografía: el nombre, el precio, la disponibilidad y el CTA forman un bloque tipográfico central con el acento de marca; no se muestra un marco vacío ni texto añadido para llenar espacio.
- Con fotografía: se leen las dimensiones del archivo y se escala dentro del lienzo con `contain`. Un marco neutro delimita también fotografías de fondo claro; el espacio de foto baja cuando existe descripción.
- La tienda encabeza la tarjeta. El marcador Lanzo conserva la forma estándar de L en el encabezado y la firma secundaria del pie. El nombre del producto y el precio reciben la mayor escala tipográfica.
- Se eliminó «Producto seleccionado» y el CTA sigue siendo texto corrido, sin apariencia de botón.

## QA final de Muse

En Farmacia Muse, generar Estado para Curitas QA sin foto, Jabón QA cuadrado, Algodón QA vertical y Crema humectante QA horizontal. Confirmar nombre y precio, ausencia de recorte, L visible, CTA y dominio; revisar la tarjeta completa en 1080 × 1920. Después, compartir un producto por Chat para confirmar que conserva la vista horizontal ya aprobada.
