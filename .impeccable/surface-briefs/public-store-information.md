# Public Store Information

Scope: The shopper-facing store header and information hierarchy in `PublicStoreHeader`. Mode: Persuade. Audience: shoppers arriving at a merchant link, often on a phone, who need to identify the business, check whether orders are being accepted, find the address and understand how fulfillment works before browsing.

## User-pinned direction

Preserve the existing cover and its configured height. Beneath it, show the store identity, description, address and fulfillment methods directly. Fulfillment methods are information, not buttons. Remove the generic information disclosure on mobile; the hierarchy can remain direct on desktop too. When configured, WhatsApp and email are icon links in mobile layouts and expand to complete labels and values on desktop. The order status uses the merchant's configured palette while keeping its meaning explicit in text.

The quote that pins this direction: “Pongo la foto y la portada sin mover la altura, abajo las descripciones, dirección y el ‘tipo de entrega’ no como boton. […] WhatsApp y correo si están configurados como iconos botones y en desktop se expanden como se ven... Completos.”

## Product truth and constraints

Keep the published order-availability result and configured weekly/exception hours as the authority. Preserve merchant identity, configured palette, address, description, contact channels, minimum order, pickup and delivery settings. Each fact appears once. The design extends the existing public-store world; it does not alter cover dimensions, catalog, cart, checkout, persistence or ordering rules. Farmacia Muse QA is the visual reference, while the shared treatment must also suit other rubros.

## Direction contract

THESIS: Recognize the merchant, understand the live order state, read the store description and address, and choose a real fulfillment method without opening a disclosure.

OWN-WORLD: Use the merchant's configured brand palette as the information system's accent. Keep existing storefront surfaces and type choices; do not impose pharmacy colors or success/warning hues over a merchant's palette. Status always keeps readable text, so color is never its only meaning.

STORY: Existing-height cover; logo, business name, rubro and headline; description; status and address; available fulfillment methods; configured contact actions and minimum order; then the catalog. On mobile, contacts reduce to icon links with accessible names. On desktop, the same links expand to the full channel and value.

FIRST VIEWPORT: Leave cover height, crop rules and responsive behavior intact. Below it, use the available width deliberately: compact identity and copy on the left, current status and practical details alongside it on desktop; a clear vertical reading order on mobile. Show fulfillment as plain informational text with icons, not control-shaped badges. Use one primary-colored status surface with explicit open/closed/paused copy.

FORM: Keep one shared responsive header for all supported rubros. No “Información” accordion. Description, address and fulfillment never repeat. Contact affordances are anchors styled as touch-friendly icon actions on mobile and expanded contact links on desktop. Reuse current merchant design tokens. This is a user-pinned direction; seed: none.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
