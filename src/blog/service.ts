/**
 * Operaciones del blog que comparten la API REST (routes/articles.tsx, panel
 * /admin) y el conector de Claude (src/mcp/server.ts).
 */
import { Bindings } from "../../types/types";
import * as store from "./store";
import { Report, normalize, validateArticle } from "./validate";

export interface Result {
  ok: boolean;
  status: number;
  message?: string;
  article?: store.Article;
  report?: Report;
  deploy?: DeployResult;
}

export interface DeployResult {
  triggered: boolean;
  message: string;
}

/** Origen público de la API (para las URLs de fotos de R2). */
export function apiOrigin(env: Bindings, requestUrl: string) {
  return env.PUBLIC_API_URL || new URL(requestUrl).origin;
}

export async function createArticle(
  env: Bindings,
  raw: Record<string, unknown>,
  opts: { origin: string; createdBy: string }
): Promise<Result> {
  const input = normalize(raw);
  if (!input.slug || !input.title) {
    return { ok: false, status: 400, message: "Faltan al menos el slug y el título (title)." };
  }
  const report = await validateArticle(env, input, { apiOrigin: opts.origin });
  const duplicate = report.errors.find((e) => e.startsWith("Ya existe un artículo"));
  if (duplicate) return { ok: false, status: 409, message: duplicate, report };
  const id = await store.insertArticle(env.DB, input, { wordCount: report.wordCount, createdBy: opts.createdBy });
  const article = (await store.getArticle(env.DB, id))!;
  return { ok: true, status: 201, article, report };
}

export async function updateArticle(
  env: Bindings,
  id: string,
  raw: Record<string, unknown>,
  opts: { origin: string }
): Promise<Result> {
  const current = await store.getArticle(env.DB, id);
  if (!current) return { ok: false, status: 404, message: "Artículo no encontrado." };
  const input = normalize(raw, current);
  const report = await validateArticle(env, input, { apiOrigin: opts.origin, articleId: current.id });
  const duplicate = report.errors.find((e) => e.startsWith("Ya existe un artículo"));
  if (duplicate) return { ok: false, status: 409, message: duplicate, report };
  if (!input.slug || !input.title) return { ok: false, status: 400, message: "El slug y el título no pueden quedar vacíos." };
  if (current.status === "published" && input.slug !== current.slug) {
    return {
      ok: false,
      status: 400,
      message: `El artículo ya está publicado en /blog/${current.slug}: cambiar el slug rompería esa URL. Despublícalo primero si de verdad hay que cambiarla.`,
    };
  }
  await store.updateArticle(env.DB, current.id, input, report.wordCount);
  const article = (await store.getArticle(env.DB, current.id))!;
  // Un artículo publicado que se edita se vuelve a construir para que el cambio llegue a la web.
  const deploy = article.status === "published" ? await triggerDeploy(env, `editado: ${article.slug}`) : undefined;
  return { ok: true, status: 200, article, report, deploy };
}

export async function checkArticle(env: Bindings, id: string, opts: { origin: string }): Promise<Result> {
  const article = await store.getArticle(env.DB, id);
  if (!article) return { ok: false, status: 404, message: "Artículo no encontrado." };
  const report = await validateArticle(env, normalize({}, article), { apiOrigin: opts.origin, articleId: article.id });
  return { ok: true, status: 200, article, report };
}

export async function publishArticle(env: Bindings, id: string, opts: { origin: string }): Promise<Result> {
  const checked = await checkArticle(env, id, opts);
  if (!checked.ok || !checked.article) return checked;
  if (checked.report!.errors.length) {
    return {
      ...checked,
      ok: false,
      status: 422,
      message: `No se puede publicar: quedan ${checked.report!.errors.length} errores por corregir.`,
    };
  }
  await store.setArticleStatus(env.DB, checked.article.id, "published");
  const article = (await store.getArticle(env.DB, checked.article.id))!;
  const deploy = await triggerDeploy(env, `publicado: ${article.slug}`);
  return { ok: true, status: 200, article, report: checked.report, deploy };
}

export async function unpublishArticle(env: Bindings, id: string): Promise<Result> {
  const current = await store.getArticle(env.DB, id);
  if (!current) return { ok: false, status: 404, message: "Artículo no encontrado." };
  await store.setArticleStatus(env.DB, current.id, "draft");
  const article = (await store.getArticle(env.DB, current.id))!;
  const deploy = await triggerDeploy(env, `despublicado: ${article.slug}`);
  return { ok: true, status: 200, article, deploy };
}

/**
 * Pide a Cloudflare Pages un build nuevo de jandrea.art (deploy hook). El blog es
 * HTML estático: un artículo publicado aparece en la web cuando termina ese build
 * (unos minutos). Sin el secreto PAGES_DEPLOY_HOOK_URL saldrá en el próximo deploy.
 */
export async function triggerDeploy(env: Bindings, reason: string): Promise<DeployResult> {
  const hook = env.PAGES_DEPLOY_HOOK_URL;
  if (!hook) {
    return {
      triggered: false,
      message:
        "No hay deploy hook configurado (secreto PAGES_DEPLOY_HOOK_URL): el cambio se verá en la web con el próximo deploy del sitio.",
    };
  }
  try {
    const res = await fetch(hook, { method: "POST" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    console.log("[blog] deploy hook", reason);
    return { triggered: true, message: "Se pidió un build nuevo del sitio: el cambio estará en jandrea.art en unos minutos." };
  } catch (err) {
    console.error("[blog] deploy hook falló", reason, err);
    return { triggered: false, message: "No se pudo pedir el build nuevo del sitio; se verá con el próximo deploy." };
  }
}
