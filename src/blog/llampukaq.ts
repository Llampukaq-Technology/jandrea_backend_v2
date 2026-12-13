/**
 * Imágenes del almacén del dueño (https://imagenes.llampukaq.com, conector
 * "Imagenes LLK") para el blog: referenciales generadas con IA y fotos suyas.
 *
 * El servidor copia la imagen al banco de fotos del blog (R2 + BlogPhoto), así el
 * artículo nunca enlaza al almacén. Lo que se registra va en `source`:
 *
 *   llampukaq:ia:<url de origen>     generada con IA
 *   llampukaq:foto:<url de origen>   foto real del dueño
 *
 * Las dos son referenciales: buscar_fotos solo las da con incluir_referenciales.
 * El id sale de la URL de origen, así que la misma URL no se sube dos veces. La
 * clave de R2 (`blog-llk-ia-…` / `blog-llk-foto-…`) es lo que mira el control de
 * calidad (validate.ts) para exigir el pie de foto a las de IA.
 */
import { Bindings } from "../../types/types";
import * as store from "./store";
import { fetchBytes, imageSize, reduced, sniffImage, TARGET_SIDE } from "./stock";

const HOST = "imagenes.llampukaq.com";
const MAX_DOWNLOAD = 20 * 1024 * 1024;
/** A partir de este peso (o de TARGET_SIDE) se guarda la versión reducida. */
const REDUCE_FROM = 2 * 1024 * 1024;

/** Pie de foto obligatorio de las imágenes generadas con IA. */
export const AI_CAPTION = "Imagen referencial";

const AI_KEY = /\/blog-photos\/file\/blog-llk-ia-[a-z0-9]+\.(jpg|png|webp)$/;
export const isAiReferenceUrl = (url: string) => AI_KEY.test(url.split(/[?#]/)[0]);

/** Lo registrado en `source`, o null si la foto no viene de Llampukaq. */
export function parseSource(source: string | null | undefined): { ai: boolean; url: string } | null {
  const m = source?.match(/^llampukaq:(ia|foto):(.+)$/);
  return m ? { ai: m[1] === "ia", url: m[2] } : null;
}

/** URL de origen limpia (sin ?… ni #…), o null si no es https://imagenes.llampukaq.com/i/… */
export function sourceUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    const ok = u.protocol === "https:" && u.host === HOST && !u.username && !u.password && /^\/i\/./.test(u.pathname);
    return ok ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

export class LlampukaqError extends Error {}

export interface LlampukaqUpload {
  url: string;
  ai: boolean;
  title: string | null;
  alt: string;
  tags: string[];
}

export async function uploadLlampukaqImage(
  env: Bindings,
  origin: string,
  input: LlampukaqUpload
): Promise<{ photo: store.BlogPhoto; reused: boolean }> {
  const from = sourceUrl(input.url);
  if (!from)
    throw new LlampukaqError(
      `Rechazada: solo se aceptan imágenes de https://${HOST}/i/… (la URL exacta que da el conector Imagenes LLK).`
    );

  const hash = await shortHash(from);
  const photoId = `foto_llk${hash}`;
  const existing = await store.getPhoto(env.DB, photoId);
  if (existing) return { photo: existing, reused: true };

  // Sin seguir redirecciones: el archivo tiene que salir del almacén.
  const original = await fetchBytes(from, MAX_DOWNLOAD, { redirect: "manual" });
  if (!original) throw new LlampukaqError("No se pudo descargar la imagen: comprueba que la URL existe y que pesa menos de 20 MB.");
  const type = sniffImage(original);
  if (!type) throw new LlampukaqError("El archivo no es una imagen JPG, PNG ni WebP.");
  const size = imageSize(original);
  if (!size) throw new LlampukaqError("No se pudo leer el tamaño de la imagen.");

  const big = Math.max(size.width, size.height) > TARGET_SIDE || original.length > REDUCE_FROM;
  const small = big ? await reduced(from, size) : null;
  const { width, height } = small ? small.dims : size;
  const key = `blog-llk-${input.ai ? "ia" : "foto"}-${hash}.${small ? "jpg" : type.ext}`;
  await env.MY_BUCKET.put(key, small ? small.bytes : original, {
    httpMetadata: { contentType: small ? "image/jpeg" : type.mime },
  });

  const title = input.title ? ` "${input.title}".` : "";
  await store.insertPhoto(env.DB, {
    id: photoId,
    url: `${origin}/blog-photos/file/${key}`,
    r2Key: key,
    width,
    height,
    alt: input.alt,
    tags: Array.from(new Set(["referencial", "llampukaq", ...(input.ai ? ["ia"] : []), ...input.tags])),
    approved: true,
    notes: input.ai
      ? `Imagen referencial de Llampukaq, generada con IA.${title} No es un trabajo entregado: no la describas como tal. Pie de foto obligatorio: "${AI_CAPTION}".`
      : `Foto real del dueño, guardada en Llampukaq.${title} Sin pie de foto obligatorio.`,
    source: `llampukaq:${input.ai ? "ia" : "foto"}:${from}`,
    takenAt: null,
  });
  const photo = await store.getPhoto(env.DB, photoId);
  if (!photo) throw new LlampukaqError("La imagen se subió pero no se pudo registrar. Reintenta.");
  return { photo, reused: false };
}

async function shortHash(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest).subarray(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
