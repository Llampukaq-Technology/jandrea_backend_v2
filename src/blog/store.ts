/**
 * Acceso a D1 del blog: artículos y biblioteca de fotos. Los productos del
 * catálogo vienen de ERPNext (src/erp). SQL directo (sin Prisma), igual que routes/banners.tsx: el blog
 * y el conector de Claude no deben depender del motor de Prisma.
 */
import { Bindings } from "../../types/types";
import { getCatalog } from "../erp/sync";
import { formatWords } from "./markdown";

// ─── Tipos ───────────────────────────────────────────────────────────────────

export interface FaqItem {
  q: string;
  a: string;
}
export interface RelatedLink {
  href: string;
  label: string;
}

export interface Article {
  id: string;
  slug: string;
  status: "draft" | "published";
  title: string;
  seoTitle: string;
  description: string;
  excerpt: string;
  keyword: string;
  keywords: string[];
  category: string;
  coverImage: string;
  coverAlt: string;
  summary: string[];
  body: string;
  faq: FaqItem[];
  products: string[];
  related: RelatedLink[];
  whatsappText: string | null;
  notes: string | null;
  wordCount: number;
  createdBy: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ArticleRow extends Omit<Article, "keywords" | "summary" | "faq" | "products" | "related"> {
  keywords: string;
  summary: string;
  faq: string;
  products: string;
  related: string;
}

export interface BlogPhoto {
  id: string;
  url: string;
  r2Key: string | null;
  width: number | null;
  height: number | null;
  alt: string;
  tags: string[];
  approved: boolean;
  notes: string | null;
  source: string | null;
  takenAt: string | null;
  createdAt: string;
}

interface PhotoRow extends Omit<BlogPhoto, "tags" | "approved"> {
  tags: string;
  approved: number;
}

const json = <T,>(s: string | null | undefined, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

const toArticle = (r: ArticleRow): Article => ({
  ...r,
  keywords: json(r.keywords, []),
  summary: json(r.summary, []),
  faq: json(r.faq, []),
  products: json(r.products, []),
  related: json(r.related, []),
});

const toPhoto = (r: PhotoRow): BlogPhoto => ({ ...r, tags: json(r.tags, []), approved: Boolean(r.approved) });

// ─── Artículos ───────────────────────────────────────────────────────────────

/** Campos editables (los que llegan de /admin o del conector de Claude). */
export const ARTICLE_FIELDS = [
  "slug",
  "title",
  "seoTitle",
  "description",
  "excerpt",
  "keyword",
  "keywords",
  "category",
  "coverImage",
  "coverAlt",
  "summary",
  "body",
  "faq",
  "products",
  "related",
  "whatsappText",
  "notes",
] as const;
export type ArticleInput = Pick<Article, (typeof ARTICLE_FIELDS)[number]>;

const JSON_FIELDS = new Set(["keywords", "summary", "faq", "products", "related"]);

export async function listArticles(db: D1Database, opts: { publishedOnly: boolean }) {
  const where = opts.publishedOnly ? `WHERE "status" = 'published'` : "";
  const order = opts.publishedOnly
    ? `ORDER BY "publishedAt" DESC`
    : `ORDER BY CASE "status" WHEN 'draft' THEN 0 ELSE 1 END, "updatedAt" DESC`;
  const { results } = await db.prepare(`SELECT * FROM "Article" ${where} ${order}`).all<ArticleRow>();
  return results.map(toArticle);
}

export async function getArticle(db: D1Database, idOrSlug: string) {
  const row = await db
    .prepare(`SELECT * FROM "Article" WHERE "id" = ?1 OR "slug" = ?1 LIMIT 1`)
    .bind(idOrSlug)
    .first<ArticleRow>();
  return row ? toArticle(row) : null;
}

export async function insertArticle(db: D1Database, a: ArticleInput, extra: { wordCount: number; createdBy: string }) {
  const now = new Date().toISOString();
  const id = `art_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  await db
    .prepare(
      `INSERT INTO "Article" ("id","slug","status","title","seoTitle","description","excerpt","keyword","keywords","category","coverImage","coverAlt","summary","body","faq","products","related","whatsappText","notes","wordCount","createdBy","publishedAt","createdAt","updatedAt")
       VALUES (?1,?2,'draft',?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,NULL,?21,?21)`
    )
    .bind(
      id,
      a.slug,
      a.title,
      a.seoTitle,
      a.description,
      a.excerpt,
      a.keyword,
      JSON.stringify(a.keywords),
      a.category,
      a.coverImage,
      a.coverAlt,
      JSON.stringify(a.summary),
      a.body,
      JSON.stringify(a.faq),
      JSON.stringify(a.products),
      JSON.stringify(a.related),
      a.whatsappText,
      a.notes,
      extra.wordCount,
      extra.createdBy,
      now
    )
    .run();
  return id;
}

export async function updateArticle(db: D1Database, id: string, a: ArticleInput, wordCount: number) {
  const sets = ARTICLE_FIELDS.map((f, i) => `"${f}" = ?${i + 2}`).join(", ");
  const values = ARTICLE_FIELDS.map((f) => (JSON_FIELDS.has(f) ? JSON.stringify(a[f]) : a[f]));
  const n = ARTICLE_FIELDS.length;
  await db
    .prepare(`UPDATE "Article" SET ${sets}, "wordCount" = ?${n + 2}, "updatedAt" = ?${n + 3} WHERE "id" = ?1`)
    .bind(id, ...values, wordCount, new Date().toISOString())
    .run();
}

export async function setArticleStatus(db: D1Database, id: string, status: "draft" | "published") {
  const now = new Date().toISOString();
  // La fecha de publicación se conserva al volver a publicar (no "rejuvenece" el artículo).
  await db
    .prepare(
      `UPDATE "Article" SET "status" = ?2, "publishedAt" = CASE WHEN ?2 = 'published' THEN COALESCE("publishedAt", ?3) ELSE "publishedAt" END, "updatedAt" = ?3 WHERE "id" = ?1`
    )
    .bind(id, status, now)
    .run();
}

export async function deleteArticle(db: D1Database, id: string) {
  await db.prepare(`DELETE FROM "Article" WHERE "id" = ?1`).bind(id).run();
}

export async function slugTaken(db: D1Database, slug: string, exceptId?: string) {
  const row = await db
    .prepare(`SELECT "id" FROM "Article" WHERE "slug" = ?1 AND "id" != ?2 LIMIT 1`)
    .bind(slug, exceptId ?? "")
    .first();
  return Boolean(row);
}

// ─── Fotos ───────────────────────────────────────────────────────────────────

export async function listPhotos(db: D1Database, opts: { approvedOnly: boolean }) {
  const where = opts.approvedOnly ? `WHERE "approved" = 1` : "";
  const { results } = await db
    .prepare(`SELECT * FROM "BlogPhoto" ${where} ORDER BY "takenAt" DESC, "createdAt" DESC`)
    .all<PhotoRow>();
  return results.map(toPhoto);
}

export async function getPhoto(db: D1Database, id: string) {
  const row = await db.prepare(`SELECT * FROM "BlogPhoto" WHERE "id" = ?1`).bind(id).first<PhotoRow>();
  return row ? toPhoto(row) : null;
}

export async function insertPhoto(
  db: D1Database,
  p: Omit<BlogPhoto, "createdAt" | "approved"> & { approved: boolean }
) {
  await db
    .prepare(
      `INSERT INTO "BlogPhoto" ("id","url","r2Key","width","height","alt","tags","approved","notes","source","takenAt","createdAt")
       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)`
    )
    .bind(
      p.id,
      p.url,
      p.r2Key,
      p.width,
      p.height,
      p.alt,
      JSON.stringify(p.tags),
      p.approved ? 1 : 0,
      p.notes,
      p.source,
      p.takenAt,
      new Date().toISOString()
    )
    .run();
}

export async function updatePhoto(
  db: D1Database,
  id: string,
  p: { alt?: string; tags?: string[]; approved?: boolean; notes?: string | null }
) {
  const cur = await getPhoto(db, id);
  if (!cur) return null;
  const next = { ...cur, ...p };
  await db
    .prepare(`UPDATE "BlogPhoto" SET "alt" = ?2, "tags" = ?3, "approved" = ?4, "notes" = ?5 WHERE "id" = ?1`)
    .bind(id, next.alt, JSON.stringify(next.tags), next.approved ? 1 : 0, next.notes)
    .run();
  return next;
}

export async function deletePhoto(db: D1Database, id: string) {
  await db.prepare(`DELETE FROM "BlogPhoto" WHERE "id" = ?1`).bind(id).run();
}

// ─── Catálogo (solo lectura) ─────────────────────────────────────────────────

export interface CatalogProduct {
  id: string;
  title: string;
  slug: string;
  path: string;
  category: string;
  categorySlug: string;
  description: string;
  inStock: boolean;
}

/** Todos los productos públicos con su slug de URL (el mismo que usa el frontend). */
export async function catalogProducts(env: Bindings): Promise<CatalogProduct[]> {
  const { products, categories } = await getCatalog(env);
  const categoryTitle = new Map(categories.map((c) => [c.id, c.title]));
  return products.map((p) => {
    const slug = formatWords(p.title);
    const category = categoryTitle.get(p.categoryId) ?? "";
    return {
      id: p.id,
      title: p.title,
      slug,
      path: `/producto/${slug}`,
      category,
      categorySlug: formatWords(category),
      description: p.description,
      inStock: p.inStock,
    };
  });
}

/** Fotos de cada producto, sin repetir. */
export async function productPhotos(env: Bindings, ids: string[]): Promise<Map<string, string[]>> {
  const { byId } = await getCatalog(env);
  return new Map(
    ids.map((id) => [
      id,
      [...new Set((byId.get(id)?.variants ?? []).flatMap((v) => v.images.map((i) => normalizeAssetUrl(i.src))))],
    ])
  );
}

/**
 * Las fotos viejas del catálogo apuntan a store.jandrea.art (que hace 301 a
 * jandrea.art) o al subdominio workers.dev de este mismo Worker (= api.jandrea.art).
 */
export function normalizeAssetUrl(src: string) {
  return src
    .replace(/^https?:\/\/store\.jandrea\.art\/+/, "https://jandrea.art/")
    .replace(/^https?:\/\/jandrea-backend\.llampukaq\.workers\.dev\//, "https://api.jandrea.art/");
}

export async function catalogCategories(env: Bindings) {
  const { categories } = await getCatalog(env);
  return categories.map((c) => ({
    title: c.title,
    slug: formatWords(c.title),
    path: `/categoria/${formatWords(c.title)}`,
  }));
}
