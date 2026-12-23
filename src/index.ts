import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { isPrismaTimeout } from "./lib/prismaClients";
import { getProducts } from "../routes/getProducts";
import { Bindings } from "../types/types";
import { cors } from "hono/cors";
import newRouter from "../routes/invoice";
import newRouterProducts from "../routes/products";
import newRouterCategories from "../routes/categories";
import newRouterImages from "../routes/images";
import newRouterVideos from "../routes/videos";
import newRouterRespuestas from "../routes/mensajes";
import newRouterClub from "../routes/club";
import galeriaRouter from "../routes/galeria";
import coleccionesRouter from "../routes/colecciones";
import contabilidadRouter from "../routes/contabilidad";
import downloadRouter from "../routes/download";
import authRouter from "../routes/auth";
import userRouter from "../routes/user";
import ordersRouter from "../routes/orders";
import searchRouter from "../routes/search";
import leadsRouter from "../routes/leads";
import pedidosRouter from "../routes/pedidos";
import bannersRouter from "../routes/banners";
import articlesRouter from "../routes/articles";
import blogPhotosRouter from "../routes/blogPhotos";
import catalogsRouter from "../routes/catalogs";
import deploymentWebhookRouter from "../routes/deploymentWebhook";
import { syncFromErp, syncIfChanged } from "./erp/sync";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { handleMcp } from "./mcp/server";
import { authorizeGet, authorizePost } from "./mcp/authorize";
import { sameSecret } from "./lib/adminAuth";

const app = new Hono<{ Bindings: Bindings }>();

app.use(
  "*",
  cors({
    origin: (origin) => {
      if (!origin) return "";
      try {
        const url = new URL(origin);
        if (url.hostname === "jandrea.art" || url.hostname.endsWith(".jandrea.art")) {
          return origin;
        }
      } catch {}
      if (origin === "http://localhost:3000" || origin === "http://localhost") {
        return origin;
      }
      return "";
    },
    allowMethods: ["GET", "POST", "OPTIONS", "PATCH", "DELETE", "PUT"],
    allowHeaders: ["Content-Type", "Authorization"],
    credentials: true,
  })
);
// const validarClave = async (c: Context, next: Next) => {
//   const clave = c.req.header("x-api-key"); // clave enviada en header
//   if (clave === "03080308") {
//     await next(); // Deja pasar
//   } else {
//     return c.json({ error: "No autorizado" }, 401);
//   }
// };

app.get("/", (c) => c.json({ text: "Hi" }));

// Prisma atascado (ver src/lib/prismaClients.tsx): responder 503 en vez de
// dejar la petición colgada. El resto conserva el 500 por defecto de Hono.
app.onError((err, c) => {
  if (isPrismaTimeout(err)) {
    console.error("[Prisma Timeout]", c.req.method, c.req.path, err.message);
    return c.json(
      { success: false, message: "Servicio ocupado, intenta de nuevo en unos segundos." },
      503
    );
  }
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return c.text("Internal Server Error", 500);
});
app.route("/invoice", newRouter);
app.route("/products", newRouterProducts);
app.route("/categories", newRouterCategories);
app.route("/images", newRouterImages);
app.route("/videos", newRouterVideos);
app.route("/respuestas", newRouterRespuestas);
app.route("/club", newRouterClub);
app.route("/gallery", galeriaRouter);
app.route("/colecciones", coleccionesRouter);
app.route("/contabilidad", contabilidadRouter);
app.route("/csv", downloadRouter);
app.route("/api/auth", authRouter);
app.route("/api/user", userRouter);
app.route("/api/orders", ordersRouter);
app.route("/search", searchRouter);
app.route("/leads", leadsRouter);
app.route("/pedidos", pedidosRouter);
app.route("/banners", bannersRouter);
app.route("/articles", articlesRouter);
app.route("/blog-photos", blogPhotosRouter);
app.route("/catalogs", catalogsRouter);
app.route("/deployment_webhook", deploymentWebhookRouter);

// ─── Conector de Claude (MCP) para el blog ───────────────────────────────────
// Página de autorización (OAuth). Las rutas /oauth/*, /.well-known/* y /mcp las
// atiende OAuthProvider antes de llegar a Hono.
app.get("/authorize", authorizeGet);
app.post("/authorize", authorizePost);

/**
 * OAuthProvider envuelve toda la API: atiende el registro de clientes, los
 * tokens y los metadatos OAuth, exige un token válido en /mcp y deja pasar todo
 * lo demás a Hono sin cambios. La URL pública sale de PUBLIC_API_URL (en local,
 * http://localhost:8799); en producción es https://api.jandrea.art.
 */
function createProvider(base: string) {
  const resource = `${base}/mcp`;
  return new OAuthProvider<Bindings>({
    apiRoute: "/mcp",
    apiHandler: { fetch: (request: Request, env: Bindings) => handleMcp(request, env) },
    defaultHandler: { fetch: (request: Request, env: Bindings, ctx: ExecutionContext) => app.fetch(request, env, ctx) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: ["blog", "offline_access"],
    requiredScopes: ["blog"],
    resourceMetadata: { resource, resource_name: "Blog de Jandrea Art" },
    accessTokenTTL: 3600,
    refreshTokenTTL: 90 * 24 * 3600,
    refreshTokenIdleTTL: 30 * 24 * 3600,
    // Para pruebas y clientes sin OAuth (Claude Code, curl): la clave de admin
    // como token Bearer. Nunca se registra ni se devuelve.
    resolveExternalToken: async ({ token, env }) => {
      const expected = env.LEADS_ADMIN_KEY;
      if (!expected || !token || !(await sameSecret(token, expected))) return null;
      return { props: { role: "admin", via: "clave" }, audience: resource };
    },
  });
}

let provider: { base: string; instance: OAuthProvider<Bindings> } | null = null;

export default {
  fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const base = (env.PUBLIC_API_URL || "https://api.jandrea.art").replace(/\/+$/, "");
    if (!provider || provider.base !== base) provider = { base, instance: createProvider(base) };
    return provider.instance.fetch(request, env, ctx);
  },
  /** Crons (wrangler.jsonc → triggers): el diario trae todo ERPNext; el otro, solo si algo cambió. */
  async scheduled(event: ScheduledController, env: Bindings, _ctx: ExecutionContext) {
    if (event.cron === "0 9 * * *") await syncFromErp(env, "cron");
    else await syncIfChanged(env);
  },
};
