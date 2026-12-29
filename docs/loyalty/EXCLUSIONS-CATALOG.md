# LOY-EXCLUSIONS-CATALOG-01 · Administrador visual (fase 2)

## Alcance

Este documento cubre el contrato Cloud y la integración visual del administrador de exclusiones en Fidelización → Monedero de farmacia. La política conserva exactamente `excluded_product_ids`, `excluded_category_ids` y `excluded_laboratory_ids` como arrays de texto; no se agregan campos obligatorios ni se cambian reglas económicas.

## Fuentes de autoridad

- La búsqueda y resolución autorizadas leen el catálogo Cloud `public.pos_products`, `public.pos_categories` y `public.pos_laboratories`.
- La licencia efectiva viene de `private.validate_pos_sync_context`, a partir de las credenciales del contexto POS. Los parámetros del navegador no establecen el `license_id` de la consulta.
- Ambas RPC nuevas comprueban `settings_controls` y la elegibilidad Farmacia Pro Cloud. Las tablas del catálogo mantienen sus grants y RLS actuales.
- La lectura Local solo puede añadir una etiqueta explicativa a una referencia que Cloud no resolvió. No acredita una selección. Un alias Local de laboratorio se presenta con nombre únicamente si hay `clientIds` exacto, una proyección Local sincronizada y una segunda resolución exitosa del ID canónico en Cloud.

Las tablas de catálogo revocan acceso directo a `anon` y `authenticated`; por eso las RPC de lectura usan `SECURITY DEFINER`. Su owner es `postgres`, fijan `search_path = ''`, validan actor/permisos, resuelven tenant desde el contexto firmado y retornan campos acotados. Se revocan grants generales, incluido `service_role`; la ejecución de transporte sigue el patrón POS existente para `anon`/`authenticated`, con autorización efectiva dentro de la función.

## API JavaScript

Importar desde `src/services/salesCloud/loyaltyWalletExclusionCatalog.js`.

### `searchLoyaltyExclusionCatalog`

```js
const page = await searchLoyaltyExclusionCatalog({
  licenseKey,
  entityType: 'product', // 'product' | 'category' | 'laboratory'
  query: 'paracetamol',
  cursor: null,
  pageSize: 25,
  categoryId: null, // opcional; solo product, identidad Cloud del tenant actual
  laboratoryId: null, // opcional; solo product, identidad Cloud del tenant actual
  status: 'active', // opcional: 'active' | 'inactive' | 'archived'
  actorHandle,
  signal: abortController.signal
});
```

Respuesta:

```js
{
  source: 'cloud',
  verified: true,
  entityType: 'product',
  query: 'paracetamol',
  pageSize: 25,
  filters: { categoryId: null, laboratoryId: null, status: 'active' },
  cursorReset: false, // true si el cursor recibido pertenecía a otro alcance
  items: [{
    id: 'product-cloud-id', // identidad canónica Cloud
    name: 'Paracetamol 500 mg',
    barcode: '7500000000000',
    sku: 'MED-500',
    activeSubstance: 'Paracetamol',
    presentation: 'Tabletas 500 mg',
    category: { id: 'category-cloud-id', name: 'Analgésicos', status: 'active' },
    laboratory: { id: 'laboratory-cloud-id', name: 'Laboratorios Ejemplo', status: 'active' },
    status: 'active', // 'active' | 'inactive' | 'archived'
    selectable: true
  }],
  hasMore: true,
  nextCursor: {
    sortName: 'paracetamol 500 mg', id: 'product-cloud-id',
    scope: {
      entityType: 'product', query: 'paracetamol',
      categoryId: null, laboratoryId: null, status: 'active'
    }
  }
}
```

Categorías y laboratorios devuelven `id`, `name`, `status` y `selectable`. Los filtros `categoryId` y `laboratoryId` solo se admiten para productos; `status` se admite para los tres tipos. La RPC valida cada ID de filtro contra el tenant efectivo y aplica todas las condiciones en SQL antes de keyset y `LIMIT`. Una combinación incompatible falla con `LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID`; un filtro inexistente o de otro tenant falla con `LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID`. Una coincidencia de nombre histórico del laboratorio puede incluir `matchedAlias`; se acepta solo desde texto de producto que ya está ligado al laboratorio por su FK canónica `laboratory_id`. Los productos no incluyen precio, costo, existencias, movimientos ni datos de clientes.

Los IDs de categoría y laboratorio usan columnas PostgreSQL `text`; se transmiten completos, sin recorte. JavaScript y RPC limitan cada ID de filtro a 2048 bytes UTF-8 como protección del tamaño de entrada. Este límite admite los IDs válidos largos usados por el catálogo y mantiene la comprobación de pertenencia al tenant en PostgreSQL.

`pageSize` predeterminado es 25 y el máximo servidor es 50. El query admite hasta 120 caracteres y requiere al menos 3 caracteres cuando no está vacío, para que la búsqueda parcial use índices de trigramas en catálogos grandes. La búsqueda es insensible a mayúsculas y acentos. Código de barras y SKU se normalizan sin espacios y admiten búsqueda parcial. El cursor continúa por la pareja ordenada normalizada `name,id`, sin offset ni recuento total. No hay un snapshot entre peticiones: una inserción/borrado no repite filas, pero un cambio de nombre puede mover una fila entre páginas. Query vacío devuelve una página acotada; la UI no debe llamar el servicio al abrir Configuración ni descargar todas las páginas para seleccionar todo.

Usar un `AbortController` por consulta y descartar una respuesta anterior cuando cambie query, entidad, licencia, actor o filtro. El cursor queda ligado obligatoriamente a tipo, query y filtros; al pasar un cursor de otro alcance o un cursor legacy sin `scope`, el servicio lo descarta, inicia la primera página y devuelve `cursorReset: true`. Si un cliente llama directamente a la RPC con un cursor sin `scope`, el servidor lo rechaza con `LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID`; un alcance completo pero diferente falla con `LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE`. La clave `sortName` conserva el texto completo del catálogo y no se trunca.

Cuando se omite `actorHandle`, cada servicio captura una sola autoridad con `actorRuntimeController` y la reutiliza para RPC y lecturas Local. Un handle explícito mantiene el mismo contrato. Actor, sesión, licencia, tenant físico o generación que cambien durante una operación producen un rechazo de contexto obsoleto; nunca convierten la evidencia Local en un resultado recuperable. La lectura Local queda ligada al nombre, identidad opaca y generación de la base física tenant-scoped. Los mappers Cloud de productos y categorías pueden producir filas sin `businessKey`; al estar ya aisladas por esa base física se pueden usar para etiquetar estado pendiente. Si una fila declara un `businessKey` ajeno, se descarta. La evidencia Local sigue sin confirmar identidad Cloud ni permitir nuevas exclusiones.

### `resolveLoyaltyExclusions`

```js
const resolved = await resolveLoyaltyExclusions({
  licenseKey,
  actorHandle,
  idsByType: {
    product: policy.excluded_product_ids,
    category: policy.excluded_category_ids,
    laboratory: policy.excluded_laboratory_ids
  },
  signal
});
```

Respuesta:

```js
{
  source: 'cloud',
  verified: true,
  itemsByType: {
    product: [{
      storedId: 'product-old-id', // se conserva exactamente
      canonicalId: 'product-old-id',
      name: 'Producto archivado',
      status: 'archived',
      eligibleForNewExclusion: false,
      identitySource: 'cloud',
      reason: null
    }],
    category: [],
    laboratory: []
  }
}
```

Estados de resolución: `active`, `inactive`, `archived`, `unknown`, `pending_sync`, `sync_conflict` y `local_only`. Para `unknown` no se presenta nombre ni identidad canónica. Que una referencia no exista en el tenant Cloud también cubre una ID de otro tenant; no se informa si ese otro registro existe. El estado Local es una pista no autoritativa y nunca habilita una selección. Un ID Local pendiente no se transforma en ID Cloud. Las referencias históricas largas siguen siendo texto íntegro: resolución y cursor no aplican el límite nuevo de 256 caracteres que imponía esta API; se mantiene el máximo de 500 referencias por array.

Un alias histórico de laboratorio se puede resolver para mostrar el nombre solo cuando la proyección contiene ese ID exacto en `clientIds`, está sincronizada y Cloud confirma el ID canónico. La respuesta conserva cada ocurrencia y su `storedId` original, informa `canonicalId` solo tras la confirmación Cloud y marca `identitySource: 'verified_local_alias'`; no reescribe la política ni lo habilita para nuevas selecciones. Los alias duplicados siguen el orden y la cardinalidad persistidos. Los nombres legacy sin relación canónica verificable quedan sin resolver.

Esta confirmación es nominal: indica qué entidad Cloud corresponde al alias para mostrar su nombre. No acredita que la política persistida contenga el `canonicalId` ni que el evaluador económico esté excluyendo esa entidad. El evaluador continúa usando los IDs que están guardados en los arrays; la resolución no modifica sus entradas ni sus efectos.

Cada array admite hasta 500 IDs. El resolver mantiene orden y duplicados de entrada para representar la política persistida. Nunca limpia, reemplaza o guarda una política.

## RPC de servidor

### `pos_loyalty_search_exclusion_catalog_v1`

Argumentos funcionales: `p_entity_type`, `p_query`, `p_page_size`, `p_cursor`, más `p_category_id`, `p_laboratory_id` y `p_status`, todos opcionales después de los argumentos existentes. El transporte agrega `p_license_key`, `p_device_fingerprint`, `p_security_token` y `p_staff_session_token`. El servidor valida tipo, query, cursor, combinaciones, pertenencia al tenant y máximo de página. Devuelve como máximo 50 items y un cursor solo si hay más. No calcula total de productos afectados por categoría.

### `pos_loyalty_resolve_exclusions_v1`

`p_exclusions` acepta únicamente los tres nombres de arrays de la política, con hasta 500 strings por tipo. Cada join usa tanto el ID como el `license_id` autorizado y conserva textos históricos largos. Un registro de otra licencia y una ID desconocida tienen la misma respuesta `unknown` sin nombre.

Ambas funciones siguen el contrato efectivo POS de autenticación y permisos. La migración no otorga lectura directa de tablas ni credenciales nuevas.

## Validación del guardado

`pos_loyalty_save_program_policy_v1` conserva estructura, versión esperada, actor, permisos, valores económicos y límite de 500. Después de bloquear `pos_loyalty_programs` y comprobar la versión, compara cada array entrante con la política de la versión persistida vigente.

- Solo una ID añadida se comprueba contra el catálogo del mismo `license_id`; producto, categoría y laboratorio deben estar activos y no archivados. La fila se bloquea `FOR SHARE` durante la escritura para serializar cambios concurrentes de catálogo.
- Una ID nueva inexistente, Local sin reconocimiento Cloud, de otro tenant o archivada se rechaza con `LOYALTY_EXCLUSION_REFERENCE_INVALID`.
- La repetición de una ID introducida en la misma escritura se rechaza con `LOYALTY_EXCLUSION_DUPLICATE`. Duplicados ya persistidos se toleran si la escritura no añade otra ocurrencia, para no invalidar una política anterior.
- Una referencia que ya estaba en la política vigente se conserva aunque hoy esté archivada o no pueda resolverse. La compatibilidad no se aplica después de quitarla: volver a añadirla en otra versión exige verificarla como activa.
- Cualquier rechazo aborta la escritura completa y no publica una versión parcial. La concurrencia de políticas conserva `LOYALTY_POLICY_VERSION_CONFLICT`.

No se limpian arrays históricos ni se convierten aliases durante lectura o guardado. Los efectos de `excluded_category_ids` actuales y futuros siguen gobernados por el evaluador de elegibilidad existente, que compara la categoría Cloud del producto con el ID de política. La UI no debe calcular un recuento local como si fuera un total Cloud.

## Errores para la UI

- `LOYALTY_EXCLUSION_CATALOG_PARAMETER_INVALID`, `LOYALTY_EXCLUSION_CATALOG_CURSOR_INVALID`, `LOYALTY_EXCLUSION_CATALOG_CURSOR_STALE`, `LOYALTY_EXCLUSION_CATALOG_FILTER_INVALID`, `LOYALTY_EXCLUSION_CATALOG_FILTER_COMBINATION_INVALID`, `LOYALTY_EXCLUSION_CATALOG_QUERY_TOO_SHORT`: corregir parámetros y empezar una búsqueda nueva. El servicio reinicia automáticamente un cursor legacy sin alcance o de otro alcance e informa `cursorReset`.
- `LOYALTY_EXCLUSION_CATALOG_UNAVAILABLE`, fallo de red o respuesta inválida: mostrar que no hubo verificación; conservar el borrador y la política persistida.
- `POS_PERMISSION_DENIED` o `LOYALTY_PHARMACY_PRO_CLOUD_REQUIRED`: invalidar contexto y pedir reautorización o informar que el programa no está disponible.
- `LOYALTY_EXCLUSION_RESOLUTION_UNAVAILABLE` o `LOYALTY_EXCLUSION_RESOLUTION_PARAMETER_INVALID`: mantener la lista guardada y reportar error de resolución.
- `LOYALTY_EXCLUSION_REFERENCE_INVALID` o `LOYALTY_EXCLUSION_DUPLICATE` al guardar: no confirmar el borrador; volver a consultar y presentar las IDs rechazadas.
- `LOYALTY_POLICY_VERSION_CONFLICT`: recargar la política versionada antes de volver a editar.
- `LOYALTY_PROGRAM_CLOSED`: el servidor cerró definitivamente el programa; conservar el borrador para revisión, indicar el estado cerrado y no volver a ofrecer el guardado.

Errores de consulta/resolución no implican escritura. La interfaz no debe guardar ni cambiar el estado del programa por completar una búsqueda.

## Integración visual y flujo

`PharmacyLoyaltyPage` mantiene la carga diferida de `PharmacyWalletSettings`. El módulo `LoyaltyExclusionManager` y su hoja CSS se cargan dentro de esa superficie Cloud; no se importan en el cierre de arranque offline del POS ni cambian los límites PWA.

- El formulario reemplaza los tres campos de texto por un resumen de productos, categorías y laboratorios con conteos `n/500`, referencias visibles y retiro individual. Para una lista histórica larga muestra 20 referencias por bloque y permite expandirla; el conteo, el resolver y el payload conservan todas las ocurrencias.
- “Administrar exclusiones” abre un diálogo accesible con pestañas por entidad. La apertura autoriza una primera página alfabética limitada; el texto requiere tres caracteres, la consulta admite hasta 120, y Buscar permite repetirla. El estado de catálogo usa activo/inactivo/archivado. Las categorías y laboratorios Cloud se pueden agregar a la política o aplicar como filtros combinables de producto.
- Cada página tiene 25 filas (máximo contractual 50) y continúa solo con `nextCursor`. No hay offsets, conteo de productos afectados ni selección global. La consulta, el cambio de filtros y la paginación no escriben.
- Solo una fila devuelta y verificada por Cloud con ID canónico, `status: 'active'` y `selectable: true` puede añadirse. Alias Local, IDs manuales, registros desconocidos y archivados no se convierten en selección nueva. Las etiquetas de laboratorio por alias solo aparecen con la evidencia descrita arriba.
- El borrador conserva los tres arrays de la política tal como se recibieron: orden, duplicados, espacios y longitud de cada string. No se parsean desde texto, normalizan, deduplican ni truncan al abrir o al editar campos económicos. Retirar usa el índice de una ocurrencia y un guardado de solo economía vuelve a enviar las referencias exactas.
- Un nuevo ID duplicado se rechaza en cliente y el servidor sigue siendo autoritativo. Se admite la referencia 500; la 501 se rechaza. Un duplicado histórico no se elimina por agrupar visualmente.
- “Cerrar” el diálogo conserva el borrador. El pie del diálogo y el estado “Hay cambios en el borrador que todavía no están guardados en Cloud” distinguen los cambios locales de la versión persistida. El guardado requiere `saveLoyaltyProgramPolicy`, `expectedVersion`, `settings_controls` y confirmación completa del servidor. Un éxito solo se presenta después de una respuesta confirmada con política y versión.
- Una respuesta `LOYALTY_POLICY_VERSION_CONFLICT` conserva el borrador y desactiva Guardar. La persona puede revisar o pulsar “Recargar política actual y descartar este borrador”. No hay reintento automático ni cambio automático de `expectedVersion`. Mientras existan cambios, un guard de navegación protege cambios de ruta e historial, `beforeunload` y actualizaciones administrativas de PWA; cancelar mantiene el borrador y una confirmación de guardado Cloud libera el bloqueo.
- Un programa cerrado queda de solo lectura para mutaciones. Búsqueda Cloud, filtros y paginación por `nextCursor` siguen disponibles; agregar, retirar y guardar quedan bloqueados. El formulario marca cambios pendientes y bloquea transiciones hasta guardar; Guardar política no llama a transiciones. Activación, suspensión, reanudación y cierre siguen sus acciones existentes. FIN01 y las reglas económicas de acumulación/canje no se editan desde el administrador de exclusiones.
- Los nombres/estados resueltos se mantienen solo en memoria y se ligan a licencia, actor, sesión y generación de tenant. Una selección nueva resuelve únicamente la referencia que falta; retirar y reordenar/recorrer ocurrencias reutiliza la evidencia vigente para presentar la política, sin usar esa caché para autorizar el guardado.

## Autoridad, contexto y errores

La página solo monta la configuración cuando `evaluatePharmacyLoyaltyAccess` autoriza Farmacia Pro Cloud. Cada RPC y acción captura/revalida el handle `settings_controls`, actor, sesión, licencia y generación física del tenant. La clave de contexto incluye elegibilidad, actor y generación. Al cambiar de contexto, la UI oculta inmediatamente el estado anterior antes del efecto de recarga; el diálogo se desmonta y cancela consultas. Respuestas de búsqueda, resolución, guardado o transición obsoletas no pueden actualizar el tenant actual.

Los errores de búsqueda se presentan como “no se pudo verificar”, no como lista vacía; “sin coincidencias” solo se muestra tras una página Cloud confirmada. Los errores de resolución mantienen los IDs históricos en el borrador con estado no verificado. Una pérdida de permiso o elegibilidad cierra la autoridad de edición. El límite y la validación vuelven a comprobarse antes de construir el payload, y el servidor conserva la validación de permisos, tenant y OCC.

La UI no implementa ni sustituye `settings_controls`, validación de licencia, identidad de actor, runtime físico o permisos del servidor. No usa consultas directas a tablas Cloud ni almacena resultados del catálogo en estado global.

## Limitaciones

- No hay snapshot transaccional de catálogo entre páginas; keyset y orden estable evitan el desplazamiento típico de offset, pero un rename puede mover una fila.
- Un hard delete o un ID ajeno se muestra como `unknown`; no se consulta otro tenant para diferenciarlos. Un ID Local pendiente/conflictivo solo se etiqueta si existe una fila Local de la licencia actual.
- Alias de laboratorio sin FK canónica ni `clientIds` sincronizado no se infieren por similitud de nombre.
- La migración requiere la extensión PostgreSQL `pg_trgm` en el esquema `extensions` para índices de búsqueda parcial. Está declarada en la migración y actualmente está instalada en el proyecto activo.
- Las migraciones #759 y #764, incluida `20261230133000`, están aplicadas en el proyecto activo. La disponibilidad de sus firmas RPC no demuestra acceso de un operador ni ejecución bajo un tenant Farmacia PRO específico; la aceptación integrada con tenant y actor autorizados sigue pendiente.

## Validación y evidencia

El contrato de servicio tiene pruebas Vitest y el runner LOY-FOUNDATION de PostgreSQL puede aplicar esta migración más `supabase/tests/loy_exclusions_catalog_01_postgres.sql` dentro de su base loopback descartable. La verificación SQL real queda pendiente cuando dicho runner no esté disponible; los tests de contrato por texto no sustituyen aplicar la migración a PostgreSQL.

Las pruebas permanentes de `LoyaltyExclusionManager`, `PharmacyWalletSettings`, `useNavigationGuard`, `adminUpdateSafety`, el borrador y `loyaltyWalletExclusionCatalog` cubren búsqueda Cloud, cursor, cancelación, filtros, estado histórico, duplicados, límite 500, OCC y contexto. El control incremental de resolución usa dos referencias históricas y agrega dos IDs: el comportamiento anterior enviaba 2+3+4=9 referencias en tres llamadas; el actual envía 2+1+1=4, conserva las dos filas históricas y solo agrega evidencia faltante. Esta prueba compara argumentos del servicio simulado y no acredita consultas de producción. `scripts/qa/loy-exclusions-ui-02/browser.mjs` recorre Chromium con servicios sintéticos explícitos y conserva capturas en su directorio de salida; no representa acceso a Cloud. El runner LOY-FOUNDATION de PostgreSQL puede aplicar la migración de catálogo, la de cierre terminal y correr sus contratos SQL en una base loopback descartable. Las pruebas de contrato por texto, Vitest, QA con backend simulado o metadatos `pg_proc` no equivalen a esa ejecución SQL ni a una consulta autorizada real desde el navegador.

El guardado versionado también rechaza de forma autoritativa un programa `closed` con `LOYALTY_PROGRAM_CLOSED`. El cambio de servidor, la precondición de definición y la carrera cierre/guardado están documentados en [LOY-POLICY-CLOSED-GUARD-01](POLICY-CLOSED-GUARD.md). No se altera la identidad ni la evaluación económica de exclusiones.
