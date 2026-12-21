# Base de datos de productos (retirada) y paso a ERPNext

Desde el 19-dic-2026 los productos, las categorías, los banners y los catálogos PDF de la
tienda salen de **ERPNext**. La base anterior **no se borró**: solo se dejó de usar.

## La base anterior

| Dato | Valor |
| --- | --- |
| Servicio | Cloudflare D1 |
| Nombre | `jandrea` |
| ID | `fef1843a-7621-483a-81ad-f575f05229fe` |
| Binding en el Worker | `DB` (`wrangler.jsonc`) |
| Esquema | `prisma/schema.prisma` y `migrations/` |
| Último commit que la usa para productos | `24a40d4` (repo `jandrea_backend`) |

### Tablas que ya no se usan

| Tabla | Filas | Contenido | Ahora en ERPNext |
| --- | ---: | --- | --- |
| `Producto` | 412 | Título, descripción, código (`identificador`), stock, fechas | `Item` |
| `Variants_producto` | 451 | Precio, precio anterior, medidas | `Item` con `variant_of` + `Item Price` |
| `Colors` | 568 | Colores de cada opción | Atributo `Color - Jandrea` |
| `Imagenes` | 1376 | Fotos (la primera de cada opción era el recorte transparente) | `Item` → `custom_archivos` |
| `TopicTag` | 898 | Etiquetas | Etiquetas del `Item` (`_user_tags`) |
| `Categoria` | 18 | Nombre, textos SEO, orden, foto | `Item Group` |
| `Banner` | 5 | Carrusel de la home | `Web Banner` |

`ProductoRecomendado` está en el esquema, pero nunca se creó en D1. Los PDF vivían en otro
Worker (`jandrea-catalog-api`), no en esta base.

### Tablas que siguen en uso

No borres la base. Estas tablas siguen activas:

- Cuentas: `User`, `Session`, `Account`, `Verification`, `UserFavorite`, `UserAddress`
- Ventas: `Lead`, `Order`, `OrderItem`, `FacturaSinInva`, `ProductSchema`, `DiscountSchema`
- Blog: `Article`, `BlogPhoto`
- Otros: `coleccionesTag` (nombre y etiqueta de cada colección; ERPNext no las tiene),
  `imageFromGallery`, `gastosJandrea`, `UsuarioClub`, `RespuestaPredefinidasSchema`

### Consultarla

```bash
npx wrangler d1 execute jandrea --remote --command 'SELECT * FROM "Producto" WHERE "identificador" = '"'caj002'"
npx wrangler d1 export jandrea --remote --output=respaldo.sql   # copia completa
```

## Cómo funciona ahora

```
ERPNext ──(cron diario o webhook)──▶ Worker ──▶ copia en R2 ──▶ api.jandrea.art ──▶ tienda
```

- Solo el backend habla con ERPNext (`src/erp/client.ts`) y solo lee.
- La API responde desde la copia en R2 (`jandrea-images`, `erp/catalogo.json`). Si ERPNext se
  cae, la tienda sigue funcionando con la última copia.
- Si la sincronización falla, o llega menos de la mitad de los productos, se conserva la copia anterior.
- Si cambió algo del HTML estático (productos, categorías o catálogos), se pide un build del
  sitio con `PAGES_DEPLOY_HOOK_URL`. Los banners no lo necesitan: se cargan en el navegador.

### Cambiar el nombre de un producto

La dirección sale del título: si se cambia, cambia `/producto/<nombre>`. Cada sincronización
anota la dirección anterior (`oldSlugs` en la copia) y la ofrece en `GET /products/redirects`;
el build del sitio la publica como redirección 301 a la actual. Si el producto se retira, la
redirección lleva a su categoría. El sitemap también se regenera en cada build.

### Qué campo alimenta qué

| En la tienda | En ERPNext |
| --- | --- |
| Se publica | `custom_empresa` = Jandrea, `custom_mostrar_ecommerce` activo, no deshabilitado |
| Título / descripción / código | `item_name` / `description` / `item_code` |
| Precio | `Item Price` de la lista **B2C**; si no hay, `standard_rate` |
| Precio anterior (tachado) | `custom_precio_base` |
| Fotos | `custom_archivos`: filas de tipo Imagen con `mostrar`, en el orden de la tabla |
| Opciones | Cada `Item` con `variant_of`, en orden de creación |
| Color y medidas | Atributos Color, Largo, Ancho y Alto |
| Categoría | `item_group` (sin el sufijo " - Jandrea") |
| Recomendados, nuevos, colecciones | Etiquetas del `Item` (`recomendado`, `nuevo`, …) |
| Agotado | Etiqueta **`agotado`** |
| Banners | `Web Banner`: activo, dentro de fechas, por `sort_order` |
| Catálogos PDF | `Web Catalog`: igual. La URL sale del título: `/catalogos/<slug>.pdf` |

### Actualizar

- **Cron**: todos los días a las 04:00 de Ecuador (`wrangler.jsonc` → `triggers`).
- **Webhook**: `POST https://api.jandrea.art/deployment_webhook`

```bash
curl -X POST -H "Authorization: Bearer $ERP_WEBHOOK_SECRET" "https://api.jandrea.art/deployment_webhook?wait=1"
curl -H "Authorization: Bearer $ERP_WEBHOOK_SECRET" https://api.jandrea.art/deployment_webhook   # última sincronización y avisos
```

Desde ERPNext (doctype `Webhook`): método POST a esa URL con "Enable Security" y el mismo
secreto. Conviene dispararlo a mano o desde un botón: en "al guardar" de `Item`, cada producto
editado pediría un build del sitio.

### Variables

| Nombre | Dónde |
| --- | --- |
| `ERP_ENDPOINT`, `ERP_EMPRESA`, `ERP_PRICE_LIST` | `wrangler.jsonc` → `vars` |
| `ERP_KEY`, `ERP_WEBHOOK_SECRET` | `npx wrangler secret put <nombre>` |

## Datos que ERPNext no tiene

Están congelados en `src/erp/legacy/`:

- `productos.json`: el `id` y las fechas originales de los 412 productos. Los carritos, los
  favoritos y los pedidos usan ese `id`; sin las fechas, "Nuevos" perdería el orden porque en
  ERPNext todo figura creado el 19-dic-2026. Los productos nuevos usan su `item_code` como id.
- `categorias.json`: código, orden, foto y textos SEO de las 18 categorías. Si se llenan
  `image`, `website_title` o `description` en el `Item Group`, manda ERPNext.

## Volver atrás

Desplegar de nuevo el commit `24a40d4`: los datos siguen en D1 tal como estaban. Lo que se haya
cambiado en ERPNext después no estará ahí.
