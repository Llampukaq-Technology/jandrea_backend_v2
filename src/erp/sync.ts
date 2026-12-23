/**
 * Copia del catálogo en R2 y su sincronización con ERPNext.
 *
 * La API nunca consulta ERPNext al atender una visita: responde desde la copia.
 * Así la tienda sigue en pie aunque ERPNext esté caído o lento. La copia se
 * renueva con el cron de cada minuto si algo cambió, con el diario completo
 * (wrangler.jsonc → triggers) y con
 * POST /deployment_webhook (routes/deploymentWebhook.tsx).
 */
import { Bindings } from "../../types/types";
import { triggerDeploy } from "../blog/service";
import { empresa, erpOrigin, erpStamp, readErp } from "./client";
import { trackOldSlugs } from "./redirects";
import { SNAPSHOT_VERSION, catalogSlug, transform } from "./transform";
import { Product, Snapshot, WebCatalog } from "./types";

const SNAPSHOT_KEY = "erp/catalogo.json";
const STATUS_KEY = "erp/estado.json";
/** Tiempo que cada isolate reutiliza su copia en memoria antes de mirar R2. */
const MEMORY_MS = 30_000;

export interface SyncStatus {
  ok: boolean;
  at: string;
  reason: string;
  changed?: boolean;
  deploy?: string;
  counts?: Record<string, number>;
  warnings?: string[];
  error?: string;
  /** Huella del último contenido para el que se pidió un build del sitio. */
  deployedHash?: string;
  /** Última modificación en ERPNext incluida en la copia (erpStamp). */
  stamp?: string;
}

// ─── Lectura ─────────────────────────────────────────────────────────────────

export interface Catalog extends Snapshot {
  byId: Map<string, Product>;
  byCategory: Map<string, Product[]>;
}

// Solo datos ya resueltos: en Workers una petición no puede esperar una promesa
// creada por otra (se quedaría colgada).
let memory: { at: number; etag: string; catalog: Catalog } | null = null;

function index(snapshot: Snapshot): Catalog {
  const byId = new Map<string, Product>();
  const byCategory = new Map<string, Product[]>();
  for (const p of snapshot.products) {
    byId.set(p.identificador, p);
    const list = byCategory.get(p.categoryId);
    if (list) list.push(p);
    else byCategory.set(p.categoryId, [p]);
  }
  // El id manda si coincidiera con el código de otro producto.
  for (const p of snapshot.products) byId.set(p.id, p);
  return { ...snapshot, byId, byCategory };
}

/** Catálogo vigente. La primera vez (sin copia en R2) lo trae de ERPNext. */
export async function getCatalog(env: Bindings): Promise<Catalog> {
  if (memory && Date.now() - memory.at < MEMORY_MS) return memory.catalog;
  let outdated: Snapshot | null = null;
  try {
    const object = await env.MY_BUCKET.get(
      SNAPSHOT_KEY,
      memory?.etag ? { onlyIf: { etagDoesNotMatch: memory.etag } } : undefined
    );
    if (object && "body" in object && object.body) {
      const snapshot = (await (object as R2ObjectBody).json()) as Snapshot;
      if (snapshot.version === SNAPSHOT_VERSION) {
        memory = { at: Date.now(), etag: object.etag, catalog: index(snapshot) };
        return memory.catalog;
      }
      outdated = snapshot; // formato anterior: se rehace sin perder las direcciones antiguas
    } else if (object && memory) {
      memory.at = Date.now(); // sin cambios
      return memory.catalog;
    }
  } catch (err) {
    if (!memory) throw err;
    console.error("[erp] no se pudo leer la copia de R2, se usa la de memoria", err);
    return memory.catalog;
  }
  try {
    const { snapshot } = await refresh(env, outdated);
    return index(snapshot);
  } catch (err) {
    // Con ERPNext caído (o sin ERP_KEY en local) sirve la copia de formato
    // anterior: solo le faltan los campos nuevos. Se reintenta a los MEMORY_MS.
    if (!outdated) throw err;
    console.error("[erp] no se pudo rehacer la copia, se usa la anterior", err);
    memory = { at: Date.now(), etag: "", catalog: index(outdated) };
    return memory.catalog;
  }
}

async function readJson<T>(env: Bindings, key: string): Promise<T | null> {
  const object = await env.MY_BUCKET.get(key);
  return object ? ((await object.json()) as T) : null;
}

const writeJson = (env: Bindings, key: string, value: unknown) =>
  env.MY_BUCKET.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

export const readStatus = (env: Bindings) => readJson<SyncStatus>(env, STATUS_KEY);

// ─── Sincronización ──────────────────────────────────────────────────────────

/**
 * Adjuntos de ERPNext: las URL externas se usan tal cual; los de /files/ se
 * sirven desde esta API (routes/images.tsx) para que el navegador no llame a
 * ERPNext; los privados no se publican.
 */
function publicFileUrl(env: Bindings) {
  const api = (env.PUBLIC_API_URL || "https://api.jandrea.art").replace(/\/+$/, "");
  const erp = erpOrigin(env);
  return (value: string | null): string | null => {
    let s = (value || "").trim();
    if (!s) return null;
    if (erp && s.startsWith(`${erp}/`)) s = s.slice(erp.length);
    if (s.startsWith("/files/")) return `${api}/images/erp/${s.slice("/files/".length)}`;
    return /^https?:\/\//i.test(s) ? s : null;
  };
}

const LEGACY_CATALOGS = "https://jandrea-catalog-api.llampukaq.workers.dev";
/** jandrea.art/catalogos/<slug>.pdf lo sirve esta misma API: no puede ser su propio origen. */
const isOwnCatalogUrl = (url: string) => /^https?:\/\/([a-z0-9-]+\.)*jandrea\.art\/catalogos\//i.test(url);

/**
 * De dónde bajar cada PDF. Los catálogos migrados tienen en `file` su propia URL
 * pública; para esos, el archivo real sigue en el almacén del panel anterior.
 * Al subir un PDF nuevo en ERPNext se usa ese directamente.
 */
async function resolveCatalogs(catalogs: WebCatalog[], previous: Snapshot | null, warnings: string[]) {
  let stored: Map<string, string> | null = null;
  const out: WebCatalog[] = [];
  for (const c of catalogs) {
    if (!isOwnCatalogUrl(c.file)) {
      out.push({ ...c, source: c.file });
      continue;
    }
    if (!stored) {
      stored = new Map();
      try {
        const res = await fetch(`${LEGACY_CATALOGS}/api/entries`, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const entries = (await res.json()) as { title: string; r2_key: string | null; sort_order: number | null }[];
        for (const e of entries.sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0))) {
          const slug = catalogSlug(e.title || "");
          if (e.r2_key && !stored.has(slug)) {
            stored.set(slug, `${LEGACY_CATALOGS}/api/catalogs/${encodeURIComponent(e.r2_key)}`);
          }
        }
      } catch (err) {
        console.error("[erp] no se pudo leer el almacén de catálogos", err);
      }
    }
    const wanted = /\/catalogos\/([a-z0-9-]+)\.pdf/i.exec(c.file)?.[1]?.toLowerCase() ?? c.slug;
    const source =
      stored.get(wanted) ??
      previous?.catalogs.find((p) => p.id === c.id && p.file === c.file)?.source;
    if (source) out.push({ ...c, source });
    else if (c.isActive) warnings.push(`Catálogo ${c.id} (${c.title}): no se encontró su PDF, no se muestra`);
  }
  return out;
}

async function contentHash(s: Omit<Snapshot, "hash">): Promise<string> {
  // Los banners se cargan en el navegador y las fechas de modificación cambian
  // sin que cambie nada visible: ninguno de los dos obliga a publicar de nuevo.
  const visible = JSON.stringify([
    s.products.map(({ updatedAt: _u, ...p }) => p),
    s.categories,
    s.catalogs.map(({ updatedAt: _u, source: _s, ...c }) => c),
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(visible));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Las etiquetas se comparan sin tildes ni mayúsculas, pero el frontend espera las de la colección. */
async function collectionTags(env: Bindings): Promise<string[]> {
  try {
    const { results } = await env.DB.prepare(`SELECT "word" FROM "coleccionesTag"`).all<{ word: string }>();
    return results.map((r) => r.word).filter(Boolean);
  } catch (err) {
    console.error("[erp] no se pudieron leer las colecciones", err);
    return [];
  }
}

/** Lee ERPNext, valida y guarda la copia. Si algo falla, la copia anterior no se toca. */
async function refresh(env: Bindings, previous: Snapshot | null, force = false) {
  const [data, knownTags] = await Promise.all([readErp(env), collectionTags(env)]);
  const draft = transform(data, {
    empresa: empresa(env),
    fileUrl: publicFileUrl(env),
    knownTags,
    now: new Date(),
  });
  draft.catalogs = await resolveCatalogs(draft.catalogs, previous, draft.warnings);

  // Un permiso o un filtro roto en ERPNext devuelve listas vacías sin dar error.
  const before = previous?.products.length ?? 0;
  if (!draft.products.length || (!force && draft.products.length < before / 2)) {
    throw new Error(
      `ERPNext devolvió ${draft.products.length} productos y antes había ${before}: se conserva la copia anterior` +
        (draft.products.length ? " (usa ?force=1 si es correcto)" : "")
    );
  }
  const snapshot: Snapshot = {
    ...draft,
    hash: await contentHash(draft),
    oldSlugs: trackOldSlugs(previous, draft.products),
  };
  await writeJson(env, SNAPSHOT_KEY, snapshot);
  memory = null;
  return { snapshot };
}

/**
 * Trae los datos de ERPNext y, si cambió algo de lo que sale en el HTML
 * estático, pide un build del sitio. Si el build no se pudo pedir, la siguiente
 * sincronización lo reintenta.
 */
export async function syncFromErp(
  env: Bindings,
  reason: string,
  { force = false } = {}
): Promise<SyncStatus> {
  const at = new Date().toISOString();
  const [previous, last] = await Promise.all([
    readJson<Snapshot>(env, SNAPSHOT_KEY),
    readStatus(env),
  ]);
  try {
    // Antes de leer: lo que se guarde durante la lectura lo recoge la siguiente.
    const stamp = await erpStamp(env);
    const { snapshot } = await refresh(env, previous, force);
    const pending = snapshot.hash !== last?.deployedHash;
    const deploy = pending ? await triggerDeploy(env, `erp: ${reason}`) : null;
    const status: SyncStatus = {
      ok: true,
      at,
      reason,
      changed: snapshot.hash !== previous?.hash,
      deploy: deploy?.message ?? "Sin cambios en el catálogo: no hace falta publicar de nuevo.",
      counts: {
        productos: snapshot.products.length,
        variantes: snapshot.products.reduce((n, p) => n + p.variants.length, 0),
        imagenes: snapshot.products.reduce((n, p) => n + p.variants.reduce((m, v) => m + v.images.length, 0), 0),
        categorias: snapshot.categories.length,
        banners: snapshot.banners.length,
        catalogos: snapshot.catalogs.length,
      },
      warnings: snapshot.warnings,
      deployedHash: !deploy || deploy.triggered ? snapshot.hash : last?.deployedHash,
      stamp,
    };
    await writeJson(env, STATUS_KEY, status);
    console.log("[erp] sincronizado", reason, JSON.stringify(status.counts), status.deploy);
    return status;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("[erp] falló la sincronización", reason, error);
    await writeJson(env, STATUS_KEY, { ok: false, at, reason, error, deployedHash: last?.deployedHash, stamp: last?.stamp }).catch(() => {});
    throw err;
  }
}

// ─── Banners y catálogos vigentes ────────────────────────────────────────────

export const isLive = (x: { isActive: boolean; startsAt: string | null; endsAt: string | null }, now: string) =>
  x.isActive && (!x.startsAt || x.startsAt <= now) && (!x.endsAt || x.endsAt > now);

/**
 * Cron de cada minuto: sincroniza solo si algo se guardó en ERPNext desde la
 * última vez, si aquella falló o si la copia es de un formato anterior.
 */
export async function syncIfChanged(env: Bindings): Promise<SyncStatus | null> {
  const last = await readStatus(env);
  if (last?.ok && last.stamp && last.stamp === (await erpStamp(env))) {
    const { version } = await getCatalog(env);
    if (version === SNAPSHOT_VERSION) return null;
  }
  return syncFromErp(env, "cambio en ERPNext");
}
