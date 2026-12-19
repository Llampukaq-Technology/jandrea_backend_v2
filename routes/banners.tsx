import { Hono } from "hono";
import { Bindings } from "../types/types";
import { requireAdmin } from "../src/lib/adminAuth";
import { getCatalog, isLive } from "../src/erp/sync";
import { managedInErp } from "../src/erp/queries";

/**
 * Banners del carrusel principal de la home (jandrea.art). Se gestionan en
 * ERPNext → Web Banner (src/erp).
 *
 *   GET    /banners/active   público: los que se ven ahora (activos y dentro de fechas), en orden
 *   GET    /banners          admin: todos, en orden (solo lectura)
 *
 * Crear, editar, reordenar y eliminar responden 410: se hace en ERPNext.
 * Admin = `Authorization: Bearer <LEADS_ADMIN_KEY>` (src/lib/adminAuth.ts).
 */
const bannersRouter = new Hono<{ Bindings: Bindings }>();

bannersRouter.get("/active", async (c) => {
  const { banners } = await getCatalog(c.env);
  const now = new Date().toISOString();
  // Sin caché en el navegador: las fechas de publicación se evalúan en cada visita.
  c.header("Cache-Control", "no-cache");
  return c.json({
    success: true,
    banners: banners
      .filter((b) => isLive(b, now))
      .map(({ id, alt, image, imageMobile, link, openInNewTab }) => ({
        id, alt, image, imageMobile, link, openInNewTab,
      })),
  });
});

bannersRouter.get("/", requireAdmin, async (c) => {
  const { banners } = await getCatalog(c.env);
  c.header("Cache-Control", "private, no-store");
  return c.json({ success: true, banners });
});

const readOnly = managedInErp("Web Banner");
bannersRouter.post("/", requireAdmin, readOnly);
bannersRouter.put("/order", requireAdmin, readOnly);
bannersRouter.patch("/:id", requireAdmin, readOnly);
bannersRouter.delete("/:id", requireAdmin, readOnly);

export default bannersRouter;
