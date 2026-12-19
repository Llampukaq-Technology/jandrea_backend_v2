import { Hono } from "hono";
import { erpOrigin } from "../src/erp/client";
import { Bindings } from "../types/types";

const newRouterImages = new Hono<{ Bindings: Bindings }>();

newRouterImages.post("/upload", async (c) => {
  const formData = await c.req.formData();
  const file = formData.get("imagen");

  if (!(file instanceof File)) {
    return c.json({ error: "No se envió una imagen" }, 400);
  }
  if (!file.name.match(/\.(jpg|jpeg|png|gif|webp|mp4)$/i)) {
    return c.json({ error: "Formato de imagen no soportado" }, 400);
  }

  const uniqueKey = `${crypto.randomUUID()}`;

  await c.env.MY_BUCKET.put(uniqueKey, await file.arrayBuffer(), {
    httpMetadata: { contentType: file.type },
  });

  return c.json({
    message: "Imagen subida",
    key: uniqueKey,
    url: `${c.req.url.replace(/\/upload$/, "")}/image/${uniqueKey}`,
  });
});

/**
 * Adjuntos públicos de ERPNext (/files/…): se sirven desde aquí para que el
 * navegador no tenga que llamar a ERPNext. Los de /private/files no pasan.
 */
newRouterImages.get("/erp/:path{.+}", async (c) => {
  const path = c.req.param("path").split("/").map(encodeURIComponent).join("/");
  if (!c.env.ERP_ENDPOINT || /(^|\/)\.\.?(\/|$)/.test(path)) return c.json({ error: "No encontrada" }, 404);
  const res = await fetch(`${erpOrigin(c.env)}/files/${path}`, { cf: { cacheTtl: 86400, cacheEverything: true } });
  const type = res.headers.get("Content-Type") || "";
  if (!res.ok || !/^(image|video|application\/pdf)/.test(type)) return c.json({ error: "No encontrada" }, 404);
  return new Response(res.body, {
    headers: {
      "Content-Type": type,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      // Un SVG abierto directamente podría ejecutar scripts en este dominio.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
});

newRouterImages.get("/image/:key", async (c) => {
  const key = c.req.param("key");
  // "erp/…" es la copia del catálogo, no una imagen (src/erp/sync.ts).
  if (key.startsWith("erp/")) return c.json({ error: "No encontrada" }, 404);
  const obj = await c.env.MY_BUCKET.get(key);

  if (!obj) return c.json({ error: "No encontrada" }, 404);

  return new Response(obj.body, {
    headers: { "Content-Type": obj.httpMetadata?.contentType || "image/png" },
  });
});

newRouterImages.post("/upload/full", async (c) => {
  const formData = await c.req.formData();
  const files = formData
    .getAll("imagenes")
    .filter((f) => f instanceof File) as File[];

  if (files.length === 0) {
    return c.json({ error: "No se enviaron imágenes" }, 400);
  }

  const results = await Promise.all(
    files.map(async (file) => {
      if (!file.name.match(/\.(jpg|jpeg|png|gif|webp|mp4)$/i)) {
        return { error: `Formato no soportado: ${file.name}` };
      }

      const key = crypto.randomUUID();

      await c.env.MY_BUCKET.put(key, await file.arrayBuffer(), {
        httpMetadata: { contentType: file.type },
      });

      return {
        key,
        url: `${c.req.url.replace(/\/upload$/, "")}/image/${key}`,
      };
    })
  );

  return c.json({ message: "Imágenes subidas", files: results });
});

export default newRouterImages;
