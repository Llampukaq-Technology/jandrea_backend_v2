import { Hono, MiddlewareHandler } from "hono";
import { Bindings } from "../types/types";
import { sameSecret } from "../src/lib/adminAuth";
import { readStatus, syncFromErp } from "../src/erp/sync";

/**
 * Actualiza la tienda con los datos de ERPNext sin esperar al cron diario.
 *
 *   POST /deployment_webhook          responde 202 y sincroniza en segundo plano
 *                                     (los webhooks de ERPNext cortan a los 5 s)
 *   POST /deployment_webhook?wait=1   espera y devuelve el resultado
 *   GET  /deployment_webhook          resultado de la última sincronización
 *
 * ?force=1 acepta una caída grande en el número de productos (ver src/erp/sync.ts).
 *
 * Autenticación con el secreto ERP_WEBHOOK_SECRET, de cualquiera de estas formas:
 *   Authorization: Bearer <secreto>
 *   X-Webhook-Secret: <secreto>
 *   X-Frappe-Webhook-Signature: firma que pone ERPNext al activar "Enable Security"
 */
const deploymentWebhookRouter = new Hono<{ Bindings: Bindings }>();

async function frappeSignature(body: string, secret: string) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return btoa(String.fromCharCode(...mac));
}

const requireWebhookSecret: MiddlewareHandler<{ Bindings: Bindings }> = async (c, next) => {
  const secret = c.env.ERP_WEBHOOK_SECRET;
  if (!secret) {
    return c.json({ success: false, message: "Webhook no configurado (falta ERP_WEBHOOK_SECRET)" }, 503);
  }
  const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("Authorization") || "")?.[1].trim();
  const token = bearer || c.req.header("X-Webhook-Secret")?.trim();
  const signature = c.req.header("X-Frappe-Webhook-Signature")?.trim();
  const allowed = token
    ? await sameSecret(token, secret)
    : !!signature && (await sameSecret(signature, await frappeSignature(await c.req.text(), secret)));
  if (!allowed) return c.json({ success: false, message: "No autorizado" }, 401);
  await next();
};

deploymentWebhookRouter.use("*", requireWebhookSecret);

deploymentWebhookRouter.get("/", async (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ success: true, last: await readStatus(c.env) });
});

deploymentWebhookRouter.post("/", async (c) => {
  const sync = syncFromErp(c.env, "webhook", { force: c.req.query("force") === "1" });
  if (c.req.query("wait") !== "1") {
    c.executionCtx.waitUntil(sync.catch(() => {})); // el error queda en el estado y en los logs
    return c.json({ success: true, message: "Sincronización iniciada" }, 202);
  }
  try {
    return c.json({ success: true, result: await sync });
  } catch (err) {
    return c.json({ success: false, message: err instanceof Error ? err.message : String(err) }, 502);
  }
});

export default deploymentWebhookRouter;
