/**
 * Catálogo de la tienda tal como lo sirve esta API. Se arma desde ERPNext
 * (src/erp/transform.ts) y conserva los nombres de campo que ya usaba el
 * frontend con la base de datos anterior.
 */

export interface ProductImage {
  id: string;
  src: string;
  isVideo: boolean | null;
  needContrast: boolean | null;
  variantId: string;
}

export interface ProductColor {
  id: string;
  name: string;
  /** Clave de color del frontend ("crudo", "plarojo") o un valor hexadecimal. */
  color: string;
  variantId: string;
}

export interface ProductVariant {
  /** item_code de ERPNext (de la variante o, sin variantes, del producto). */
  id: string;
  productoId: string;
  description: string | null;
  sizes_x: number | null;
  sizes_y: number | null;
  sizes_z: number | null;
  precioDocena: number | null;
  price: number;
  priceWithoutOff: number;
  /** Solo fotos reales: la API agrega la "imagen de recorte" donde el frontend la espera. */
  images: ProductImage[];
  colors: ProductColor[];
}

export interface Product {
  id: string;
  /** item_code de ERPNext. */
  identificador: string;
  title: string;
  description: string;
  /** "Ficha de ecommerce" en HTML ya limpio (richText.ts); null si no tiene. */
  ficha: string | null;
  categoryId: string;
  price: number;
  inStock: boolean;
  isPrivate: boolean;
  cantidad: number | null;
  productId: string | null;
  docena: boolean | null;
  createdAt: string;
  updatedAt: string;
  /** Atributos "Tipo de producto" e "Ideal para" del Item padre. */
  tipo: string | null;
  idealPara: string[];
  /** Todos los valores de Color, del producto y de sus opciones. */
  colores: string[];
  topicTags: { id: string; tag: string; productoId: string }[];
  variants: ProductVariant[];
}

export interface Category {
  id: string;
  seoTitle: string;
  categoryId: string;
  position: number;
  img: string;
  /** Foto cargada en el Item Group; null si no tiene. */
  foto: string | null;
  imagenPrefijo: string;
  title: string;
}

interface Scheduled {
  isActive: boolean;
  position: number;
  startsAt: string | null;
  endsAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WebBanner extends Scheduled {
  id: string;
  title: string | null;
  alt: string;
  image: string;
  imageMobile: string | null;
  link: string | null;
  openInNewTab: boolean;
}

export interface WebCatalog extends Scheduled {
  id: string;
  title: string;
  description: string;
  /** La URL pública es jandrea.art/catalogos/<slug>.pdf */
  slug: string;
  icon: string | null;
  coverImage: string | null;
  /** Valor del campo `file` en ERPNext. */
  file: string;
  /** De dónde se descarga el PDF de verdad (nunca jandrea.art: sería un bucle). */
  source: string;
}

export interface Snapshot {
  version: number;
  empresa: string;
  syncedAt: string;
  /** Huella de lo que se ve en el HTML estático: si no cambia, no hace falta otro build. */
  hash: string;
  products: Product[];
  categories: Category[];
  banners: WebBanner[];
  catalogs: WebCatalog[];
  warnings: string[];
  /** Direcciones que dejaron de existir (src/erp/redirects.ts). */
  oldSlugs?: OldSlugs;
}

/** slug antiguo → producto que lo usaba y su categoría. */
export type OldSlugs = Record<string, { id: string; categoryId: string }>;

// ─── Filas crudas de ERPNext ─────────────────────────────────────────────────

export interface ErpItem {
  name: string;
  item_name: string | null;
  item_group: string | null;
  variant_of: string | null;
  has_variants: 0 | 1;
  description: string | null;
  custom_ficha_ecommerce?: string | null;
  standard_rate: number | null;
  custom_precio_base: number | null;
  creation: string;
  modified: string;
  _user_tags: string | null;
  image: string | null;
  custom_imagen_2: string | null;
  custom_imagen_3: string | null;
  custom_imagen_4: string | null;
}
export interface ErpItemFile {
  name: string;
  archivo: string | null;
  tipo: string | null;
  mostrar: 0 | 1 | null;
  fila: number | null;
}
export interface ErpItemAttribute {
  name: string;
  attribute: string | null;
  value: string | null;
  fila: number | null;
}
export interface ErpItemPrice {
  item_code: string;
  price_list_rate: number | null;
  customer: string | null;
  valid_from: string | null;
  valid_upto: string | null;
  modified: string;
}
export interface ErpItemGroup {
  name: string;
  is_group: 0 | 1;
  image: string | null;
  website_title: string | null;
  description: string | null;
  weightage: number | null;
}
export interface ErpBanner {
  name: string;
  title: string | null;
  enabled: 0 | 1;
  sort_order: number | null;
  image: string | null;
  mobile_image: string | null;
  alt_text: string | null;
  link_url: string | null;
  open_in_new_tab: 0 | 1 | null;
  publish_from: string | null;
  publish_to: string | null;
  creation: string;
  modified: string;
}
export interface ErpCatalog {
  name: string;
  title: string | null;
  description: string | null;
  enabled: 0 | 1;
  sort_order: number | null;
  file: string | null;
  cover_image: string | null;
  icon: string | null;
  publish_from: string | null;
  publish_to: string | null;
  creation: string;
  modified: string;
}

export interface ErpData {
  items: ErpItem[];
  files: ErpItemFile[];
  attributes: ErpItemAttribute[];
  prices: ErpItemPrice[];
  groups: ErpItemGroup[];
  banners: ErpBanner[];
  catalogs: ErpCatalog[];
}
