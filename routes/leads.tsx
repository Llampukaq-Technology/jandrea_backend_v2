import { Hono } from "hono";
import { Bindings } from "../types/types";
import prismaClients from "../src/lib/prismaClients";
import { requireAdmin } from "../src/lib/adminAuth";
import {
  LeadItem,
  destinosDeLead,
  productUrl,
  sendLeadEmails,
} from "../src/lib/leadEmail";
import {
  EmailEntrega,
  Seguimiento,
  aplicarEventos,
  debeConsultarse,
  entregaKey,
  errorDeEntregas,
  fetchEmailEvents,
  parseEntregas,
  resumenEntregas,
  seguimientoConfigurado,
} from "../src/lib/emailDelivery";

/**
 * Solicitudes de cotización (leads).
 *
 *   POST   /leads                      público: crea la solicitud y envía los dos correos (cliente y equipo)
 *   POST   /leads/cotizacion           público: formulario /cotizar (multipart, con archivos → R2)
 *   GET    /leads                      admin: listado paginado (estado, tipo, q)
 *   GET    /leads/auth                 admin: valida la clave (login de /leads y /admin)
 *   GET    /leads/:id                  admin: detalle
 *   PATCH  /leads/:id                  admin: cambiar estado
 *   GET    /leads/:id/adjuntos/:n      admin: descargar un archivo de una cotización
 *   DELETE /leads/:id                  admin: eliminar (spam), con sus archivos
 *   POST   /leads/:id/reenviar-correo  admin: reenviar a quien aún no lo recibió
 *
 * Admin = `Authorization: Bearer <LEADS_ADMIN_KEY>` (secreto del Worker).
 * Los leads tienen cédula, dirección y teléfono: nunca se exponen sin clave.
 */
const leadsRouter = new Hono<{ Bindings: Bindings }>();

export const LEAD_TIPOS = ["BASICA", "COMPLETA", "COTIZACION"] as const;
export const LEAD_ESTADOS = [
  "NUEVO",
  "CONTACTADO",
  "COTIZADO",
  "CERRADO",
  "DESCARTADO",
] as const;

const MAX_ITEMS = 60;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 5;
// Confirmaciones al mismo correo por día: evita usar el formulario para
// bombardear a un tercero (el correo al cliente va a la dirección que escriban).
const CONFIRMACIONES_DIA = 3;

// Hosts de imagen aceptados en la solicitud (los que sirve el catálogo).
const IMAGE_HOSTS = new Set([
  "store.jandrea.art",
  "jandrea.art",
  "api.jandrea.art",
  "jandrea-backend.llampukaq.workers.dev",
  "images.llampukaq.com",
]);

// Formulario /cotizar. Mismas reglas en jandrea/components/Cotizacion/CotizarForm.tsx.
export const LINEAS = ["CORTE_LASER", "VELAS", "CERAMICAS", "OTROS"] as const;
export const CANALES = ["WHATSAPP", "CORREO"] as const;
const MAX_ARCHIVOS = 5;
const MB = 1024 * 1024;
const MAX_ARCHIVO = 10 * MB;
const MAX_TOTAL = 30 * MB;
const EXTENSIONES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  gif: "image/gif",
  pdf: "application/pdf",
  svg: "image/svg+xml",
  ai: "application/postscript",
  eps: "application/postscript",
  dxf: "image/vnd.dxf",
  cdr: "application/vnd.corel-draw",
};

/** Archivo de una cotización guardado en R2 (RECEIPTS_BUCKET, prefijo cotizaciones/). */
export interface Adjunto {
  key: string;
  name: string;
  size: number;
  type: string;
}

// Auth admin: src/lib/adminAuth.ts (compartida con /banners).

// ─── Validación ──────────────────────────────────────────────────────────────

const str = (v: unknown, max: number) =>
  typeof v === "string" ? v.trim().slice(0, max) : "";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function safeImage(src: unknown): string | null {
  if (typeof src !== "string" || src.length > 500) return null;
  try {
    const u = new URL(src);
    return u.protocol === "https:" && IMAGE_HOSTS.has(u.hostname) ? src : null;
  } catch {
    return null;
  }
}

type Parsed =
  | { ok: true; data: {
      tipo: (typeof LEAD_TIPOS)[number];
      nombre: string;
      email: string | null;
      telefono: string;
      cedulaRuc: string | null;
      direccion: string | null;
      notas: string | null;
      items: Omit<LeadItem, "url">[];
    } }
  | { ok: false; message: string; field?: string };

function parseLead(body: any): Parsed {
  const tipo = body?.tipo === "COMPLETA" ? "COMPLETA" : "BASICA";
  const nombre = str(body?.nombre, 120);
  const email = str(body?.email, 160).toLowerCase();
  const telefono = str(body?.telefono, 30);
  const cedulaRuc = str(body?.cedulaRuc, 20).replace(/\D/g, "");
  const direccion = str(body?.direccion, 300);
  const notas = str(body?.notas, 2000);

  if (nombre.length < 2) return { ok: false, field: "nombre", message: "Ingresa tu nombre" };
  const phoneDigits = telefono.replace(/\D/g, "");
  if (phoneDigits.length < 7 || phoneDigits.length > 15) {
    return { ok: false, field: "telefono", message: "Ingresa un número de teléfono válido" };
  }
  if (tipo === "BASICA" && !email) {
    return { ok: false, field: "email", message: "Ingresa tu correo electrónico" };
  }
  if (email && !EMAIL_RE.test(email)) {
    return { ok: false, field: "email", message: "El correo electrónico no es válido" };
  }
  if (tipo === "COMPLETA") {
    if (cedulaRuc.length !== 10 && cedulaRuc.length !== 13) {
      return {
        ok: false,
        field: "cedulaRuc",
        message: "Ingresa una cédula (10 dígitos) o RUC (13 dígitos)",
      };
    }
    if (direccion.length < 5) {
      return { ok: false, field: "direccion", message: "Ingresa tu dirección" };
    }
  }

  const rawItems: any[] = Array.isArray(body?.items) ? body.items : [];
  if (!rawItems.length) return { ok: false, message: "Tu proforma no tiene productos" };
  if (rawItems.length > MAX_ITEMS) {
    return { ok: false, message: `Máximo ${MAX_ITEMS} productos por solicitud` };
  }
  const items = rawItems.map((it) => {
    const qty = Math.floor(Number(it?.quantity));
    return {
      productoId: str(it?.productoId, 40) || null,
      identificador: str(it?.identificador, 80) || null,
      title: str(it?.title, 200) || "Producto",
      variantIndex: Math.max(0, Math.floor(Number(it?.variantIndex)) || 0),
      variantLabel: str(it?.variantLabel, 120) || null,
      quantity: Number.isFinite(qty) ? Math.min(Math.max(qty, 1), 100000) : 1,
      notes: str(it?.notes, 1000) || null,
      imageSrc: safeImage(it?.imageSrc),
    };
  });

  return {
    ok: true,
    data: {
      tipo,
      nombre,
      email: email || null,
      telefono,
      cedulaRuc: tipo === "COMPLETA" ? cedulaRuc : null,
      direccion: tipo === "COMPLETA" ? direccion : null,
      notas: notas || null,
      items,
    },
  };
}

type ParsedCotizacion =
  | {
      ok: true;
      data: {
        nombre: string;
        email: string;
        telefono: string;
        notas: string;
        lineas: (typeof LINEAS)[number][];
        lineaOtra: string | null;
        canal: (typeof CANALES)[number];
      };
      archivos: File[];
    }
  | { ok: false; message: string; field?: string; status?: 400 | 413 };

const extension = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";

/** Nombre de archivo apto para guardar y para Content-Disposition. */
const nombreSeguro = (name: string) =>
  name
    .replace(/[\u0000-\u001f\u007f"\\/]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(-120) || "archivo";

function parseCotizacion(form: FormData): ParsedCotizacion {
  const get = (k: string, max: number) => str(form.get(k), max);
  const nombre = get("razonSocial", 160);
  const email = get("email", 160).toLowerCase();
  const telefono = get("telefono", 30);
  const notas = get("detalles", 3000);
  const lineaOtra = get("lineaOtra", 120);
  const canal = get("canal", 20);
  const lineas = [...new Set(form.getAll("lineas").map((v) => str(v, 20)))].filter(
    (l): l is (typeof LINEAS)[number] => (LINEAS as readonly string[]).includes(l)
  );

  if (nombre.length < 2) {
    return { ok: false, field: "razonSocial", message: "Ingresa la razón social o tu nombre" };
  }
  const phoneDigits = telefono.replace(/\D/g, "");
  if (phoneDigits.length < 7 || phoneDigits.length > 15) {
    return { ok: false, field: "telefono", message: "Ingresa un número de teléfono válido" };
  }
  if (!email) return { ok: false, field: "email", message: "Ingresa tu correo electrónico" };
  if (!EMAIL_RE.test(email)) {
    return { ok: false, field: "email", message: "El correo electrónico no es válido" };
  }
  if (!lineas.length) return { ok: false, field: "lineas", message: "Elige al menos una línea de interés" };
  if (lineas.includes("OTROS") && lineaOtra.length < 2) {
    return { ok: false, field: "lineaOtra", message: "Cuéntanos qué otra línea te interesa" };
  }
  if (notas.length < 10) {
    return { ok: false, field: "detalles", message: "Cuéntanos un poco más de tu proyecto" };
  }
  if (!(CANALES as readonly string[]).includes(canal)) {
    return { ok: false, field: "canal", message: "Elige cómo quieres recibir tu cotización" };
  }

  const archivos = form
    .getAll("archivos")
    .filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && f.size > 0);
  if (archivos.length > MAX_ARCHIVOS) {
    return { ok: false, field: "archivos", message: `Máximo ${MAX_ARCHIVOS} archivos` };
  }
  let total = 0;
  for (const f of archivos) {
    if (!EXTENSIONES[extension(f.name)]) {
      return { ok: false, field: "archivos", message: `${nombreSeguro(f.name)}: formato no permitido` };
    }
    if (f.size > MAX_ARCHIVO) {
      return { ok: false, field: "archivos", status: 413, message: `${nombreSeguro(f.name)}: pesa más de 10 MB` };
    }
    total += f.size;
  }
  if (total > MAX_TOTAL) {
    return { ok: false, field: "archivos", status: 413, message: "Entre todos los archivos no pueden pasar de 30 MB" };
  }

  return {
    ok: true,
    data: {
      nombre,
      email,
      telefono,
      notas,
      lineas,
      lineaOtra: lineas.includes("OTROS") ? lineaOtra : null,
      canal: canal as (typeof CANALES)[number],
    },
    archivos,
  };
}

const parseAdjuntos = (json: string | null): Adjunto[] => {
  if (!json) return [];
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const parseLineas = (json: string | null): string[] | null => {
  if (!json) return null;
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Demasiadas solicitudes seguidas desde la misma IP (vale para proformas y cotizaciones). */
async function excedeLimite(prisma: any, ip: string | null) {
  if (!ip) return false;
  const recent = await prisma.lead.count({
    where: { ip, createdAt: { gte: new Date(Date.now() - RATE_WINDOW_MS) } },
  });
  return recent >= RATE_MAX;
}

const LIMITE_MSG =
  "Has enviado varias solicitudes seguidas. Intenta en unos minutos o escríbenos por WhatsApp.";

const parseItems = (json: string): LeadItem[] => {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const serialize = <
  T extends {
    items: string;
    emailEntregas: string | null;
    lineas: string | null;
    adjuntos: string | null;
  }
>(
  lead: T
) => ({
  ...lead,
  items: parseItems(lead.items),
  emailEntregas: parseEntregas(lead.emailEntregas),
  lineas: parseLineas(lead.lineas),
  // La clave de R2 no sale del backend: se descarga por posición.
  adjuntos: lead.adjuntos
    ? parseAdjuntos(lead.adjuntos).map(({ name, size, type }) => ({ name, size, type }))
    : null,
});

/**
 * Envía los correos de la solicitud y guarda el resultado de cada uno. Con
 * `soloPendientes` (reenvío desde el panel) no repite a quien ya lo recibió.
 */
async function notifyAndRecord(env: Bindings, leadId: string, soloPendientes = false) {
  const prisma = await prismaClients.fetch(env.DB);
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return null;

  const previas = parseEntregas(lead.emailEntregas);
  let destinos = destinosDeLead(env, lead);
  const omitidas: EmailEntrega[] = [];

  if (soloPendientes && previas.length) {
    destinos = previas
      .filter((e) => e.status !== "ENTREGADO" && e.status !== "OMITIDO")
      .map((e) => ({ tipo: e.tipo ?? "EQUIPO", to: e.to }));
    if (!destinos.length) return lead;
  } else if (!soloPendientes && lead.email) {
    const recientes = await prisma.lead.count({
      where: {
        email: lead.email,
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (recientes > CONFIRMACIONES_DIA) {
      destinos = destinos.filter((d) => d.tipo !== "CLIENTE");
      omitidas.push({
        tipo: "CLIENTE",
        to: lead.email,
        status: "OMITIDO",
        messageId: null,
        acceptedAt: null,
        at: new Date().toISOString(),
        detail: `No se envió: más de ${CONFIRMACIONES_DIA} solicitudes con este correo en 24 h`,
      });
    }
  }

  const nuevas = await sendLeadEmails(env, lead, parseItems(lead.items), destinos);
  const entregas =
    soloPendientes && previas.length
      ? previas.map((e) => nuevas.find((n) => entregaKey(n) === entregaKey(e)) ?? e)
      : [...nuevas, ...omitidas];
  return prisma.lead.update({
    where: { id: leadId },
    data: {
      emailEntregas: JSON.stringify(entregas),
      emailStatus: resumenEntregas(entregas),
      emailError: errorDeEntregas(entregas),
    },
  });
}

/**
 * Actualiza con los eventos reales de Cloudflare las solicitudes que aún no
 * están entregadas. Si la consulta falla no se inventa nada: queda el último
 * estado conocido y el panel indica que no se pudo comprobar.
 */
async function refreshDelivery<
  T extends { id: string; emailEntregas: string | null; emailStatus: string; emailError: string | null }
>(env: Bindings, rows: T[]): Promise<{ rows: T[]; seguimiento: Seguimiento }> {
  if (!seguimientoConfigurado(env)) return { rows, seguimiento: "sin_configurar" };

  const now = Date.now();
  const pendientes = rows
    .flatMap((r) => parseEntregas(r.emailEntregas))
    .filter((e) => debeConsultarse(e, now));
  if (!pendientes.length) return { rows, seguimiento: "activo" };

  const ids = [...new Set(pendientes.map((e) => e.messageId).filter(Boolean))] as string[];
  const desde = Math.min(...pendientes.map((e) => Date.parse(e.acceptedAt as string)));
  try {
    const eventos = ids.length
      ? await fetchEmailEvents(env, ids, new Date(desde - 60_000), new Date(now))
      : [];
    const prisma = await prismaClients.fetch(env.DB);
    const actualizadas = await Promise.all(
      rows.map(async (row) => {
        const antes = parseEntregas(row.emailEntregas);
        const despues = aplicarEventos(antes, eventos, now);
        const json = JSON.stringify(despues);
        if (!antes.length || json === JSON.stringify(antes)) return row;
        const data = {
          emailEntregas: json,
          emailStatus: resumenEntregas(despues),
          emailError: errorDeEntregas(despues),
        };
        await prisma.lead.update({ where: { id: row.id }, data });
        return { ...row, ...data };
      })
    );
    return { rows: actualizadas, seguimiento: "activo" };
  } catch (error: any) {
    console.error("[Lead Delivery Error]", error?.message || error);
    return { rows, seguimiento: "error" };
  }
}

// ─── Público ─────────────────────────────────────────────────────────────────

/** Valida los archivos de referencia (mismas reglas que /cotizacion). */
function validarArchivosAdjuntos(archivos: File[]): { message: string; status?: 413 } | null {
  if (archivos.length > MAX_ARCHIVOS) return { message: `Máximo ${MAX_ARCHIVOS} archivos` };
  let total = 0;
  for (const f of archivos) {
    if (!EXTENSIONES[extension(f.name)]) {
      return { message: `${nombreSeguro(f.name)}: formato no permitido` };
    }
    if (f.size > MAX_ARCHIVO) {
      return { message: `${nombreSeguro(f.name)}: pesa más de 10 MB`, status: 413 };
    }
    total += f.size;
  }
  if (total > MAX_TOTAL) {
    return { message: "Entre todos los archivos no pueden pasar de 30 MB", status: 413 };
  }
  return null;
}

// Acepta JSON (como siempre) o multipart/form-data: los mismos campos, `items`
// como JSON en texto y hasta 5 `archivos` de referencia (se guardan en R2 y
// quedan en lead.adjuntos, igual que en /cotizacion).
leadsRouter.post("/", async (c) => {
  const subidos: string[] = [];
  try {
    let body: any = null;
    let archivos: File[] = [];
    if ((c.req.header("content-type") || "").includes("multipart/form-data")) {
      const form = await c.req.formData().catch(() => null);
      if (form) {
        let items: unknown = [];
        try {
          items = JSON.parse(String(form.get("items") || "[]"));
        } catch {
          return c.json({ success: false, message: "Solicitud inválida" }, 400);
        }
        body = { items };
        for (const k of ["tipo", "nombre", "email", "telefono", "cedulaRuc", "direccion", "notas", "website"]) {
          body[k] = form.get(k);
        }
        archivos = form
          .getAll("archivos")
          .filter((f): f is File => typeof f === "object" && f !== null && "arrayBuffer" in f && f.size > 0);
      }
    } else {
      body = await c.req.json().catch(() => null);
    }
    if (!body) return c.json({ success: false, message: "Solicitud inválida" }, 400);

    // Honeypot: campo oculto que solo rellenan los bots.
    if (str(body.website, 200)) return c.json({ success: true, id: null });

    const parsed = parseLead(body);
    if (!parsed.ok) {
      return c.json({ success: false, message: parsed.message, field: parsed.field }, 400);
    }

    const errArchivos = validarArchivosAdjuntos(archivos);
    if (errArchivos) {
      return c.json(
        { success: false, message: errArchivos.message, field: "archivos" },
        errArchivos.status ?? 400
      );
    }

    const prisma = await prismaClients.fetch(c.env.DB);
    const ip = c.req.header("cf-connecting-ip") || null;
    if (await excedeLimite(prisma, ip)) {
      return c.json({ success: false, message: LIMITE_MSG }, 429);
    }

    // Bucket privado: se sube después de validar y del límite de solicitudes.
    const mes = new Date().toISOString().slice(0, 7);
    const adjuntos: Adjunto[] = [];
    for (const f of archivos) {
      const ext = extension(f.name);
      const key = `cotizaciones/${mes}/${crypto.randomUUID()}.${ext}`;
      await c.env.RECEIPTS_BUCKET.put(key, f.stream(), {
        httpMetadata: { contentType: EXTENSIONES[ext] },
      });
      subidos.push(key);
      adjuntos.push({ key, name: nombreSeguro(f.name), size: f.size, type: EXTENSIONES[ext] });
    }

    // El título y el enlace salen de la base de datos (no del cliente) cuando
    // el producto existe: el correo no puede llevar enlaces arbitrarios.
    const { items: rawItems, ...contact } = parsed.data;
    const ids = [...new Set(rawItems.map((i) => i.productoId).filter(Boolean))] as string[];
    const known = ids.length
      ? await prisma.producto.findMany({
          where: { id: { in: ids } },
          select: { id: true, title: true, identificador: true },
        })
      : [];
    const byId = new Map(known.map((p) => [p.id, p]));
    const items: LeadItem[] = rawItems.map((it) => {
      const p = it.productoId ? byId.get(it.productoId) : undefined;
      return {
        ...it,
        productoId: p ? p.id : null,
        identificador: p?.identificador ?? it.identificador,
        title: p?.title || it.title,
        url: p?.title ? productUrl(p.title) : null,
      };
    });

    const lead = await prisma.lead.create({
      data: {
        ...contact,
        items: JSON.stringify(items),
        totalItems: items.reduce((acc, i) => acc + i.quantity, 0),
        adjuntos: adjuntos.length ? JSON.stringify(adjuntos) : null,
        ip,
      },
    });

    // El correo no bloquea la respuesta; su resultado queda en el lead.
    c.executionCtx.waitUntil(
      notifyAndRecord(c.env, lead.id).catch((e) => console.error("[Lead Notify Error]", lead.id, e))
    );

    return c.json({ success: true, id: lead.id }, 201);
  } catch (error: any) {
    console.error("[Create Lead Error]", error);
    if (subidos.length) {
      await c.env.RECEIPTS_BUCKET.delete(subidos).catch(() => {});
    }
    return c.json(
      { success: false, message: "No pudimos registrar tu solicitud. Intenta de nuevo." },
      500
    );
  }
});

// Formulario /cotizar: multipart con los datos y hasta 5 archivos.
leadsRouter.post("/cotizacion", async (c) => {
  const subidos: string[] = [];
  try {
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ success: false, message: "Solicitud inválida" }, 400);

    // Honeypot: campo oculto que solo rellenan los bots.
    if (str(form.get("website"), 200)) return c.json({ success: true, id: null });

    const parsed = parseCotizacion(form);
    if (!parsed.ok) {
      return c.json(
        { success: false, message: parsed.message, field: parsed.field },
        parsed.status ?? 400
      );
    }

    const prisma = await prismaClients.fetch(c.env.DB);
    const ip = c.req.header("cf-connecting-ip") || null;
    if (await excedeLimite(prisma, ip)) {
      return c.json({ success: false, message: LIMITE_MSG }, 429);
    }

    // Bucket privado: /api/orders/receipt/ solo sirve el prefijo receipts/.
    const mes = new Date().toISOString().slice(0, 7);
    const adjuntos: Adjunto[] = [];
    for (const f of parsed.archivos) {
      const ext = extension(f.name);
      const key = `cotizaciones/${mes}/${crypto.randomUUID()}.${ext}`;
      await c.env.RECEIPTS_BUCKET.put(key, f.stream(), {
        httpMetadata: { contentType: EXTENSIONES[ext] },
      });
      subidos.push(key);
      adjuntos.push({ key, name: nombreSeguro(f.name), size: f.size, type: EXTENSIONES[ext] });
    }

    const { lineas, ...datos } = parsed.data;
    const lead = await prisma.lead.create({
      data: {
        ...datos,
        tipo: "COTIZACION",
        lineas: JSON.stringify(lineas),
        adjuntos: adjuntos.length ? JSON.stringify(adjuntos) : null,
        items: "[]",
        totalItems: 0,
        ip,
      },
    });

    c.executionCtx.waitUntil(
      notifyAndRecord(c.env, lead.id).catch((e) => console.error("[Lead Notify Error]", lead.id, e))
    );

    return c.json({ success: true, id: lead.id }, 201);
  } catch (error: any) {
    console.error("[Create Cotizacion Error]", error);
    if (subidos.length) {
      await c.env.RECEIPTS_BUCKET.delete(subidos).catch(() => {});
    }
    return c.json(
      { success: false, message: "No pudimos registrar tu solicitud. Intenta de nuevo." },
      500
    );
  }
});

// ─── Admin ───────────────────────────────────────────────────────────────────

leadsRouter.get("/", requireAdmin, async (c) => {
  try {
    const prisma = await prismaClients.fetch(c.env.DB);
    const page = Math.max(1, parseInt(c.req.query("page") || "1") || 1);
    const limit = Math.min(100, Math.max(1, parseInt(c.req.query("limit") || "20") || 20));
    const estado = c.req.query("estado");
    const tipo = c.req.query("tipo");
    const q = (c.req.query("q") || "").trim();

    const where: any = {};
    if (estado && (LEAD_ESTADOS as readonly string[]).includes(estado)) where.estado = estado;
    if (tipo && (LEAD_TIPOS as readonly string[]).includes(tipo)) where.tipo = tipo;
    if (q) {
      where.OR = [
        { nombre: { contains: q } },
        { email: { contains: q.toLowerCase() } },
        { telefono: { contains: q } },
        { cedulaRuc: { contains: q } },
      ];
    }

    const [leads, total, porEstado] = await Promise.all([
      prisma.lead.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.lead.count({ where }),
      prisma.lead.groupBy({ by: ["estado"], _count: { _all: true } }),
    ]);

    const { rows, seguimiento } = await refreshDelivery(c.env, leads);

    return c.json({
      success: true,
      seguimiento,
      leads: rows.map(serialize),
      counts: Object.fromEntries(porEstado.map((g) => [g.estado, g._count._all])),
      pagination: { currentPage: page, totalPages: Math.ceil(total / limit), total, limit },
    });
  } catch (error: any) {
    console.error("[List Leads Error]", error);
    return c.json({ success: false, message: "Error obteniendo solicitudes" }, 500);
  }
});

// Solo valida la clave (login de /leads y /admin). No toca la base de datos:
// funciona aunque falle D1 o falte aplicar la migración. Debe ir antes de "/:id".
leadsRouter.get("/auth", requireAdmin, (c) => c.json({ success: true }));

leadsRouter.get("/:id", requireAdmin, async (c) => {
  const prisma = await prismaClients.fetch(c.env.DB);
  const lead = await prisma.lead.findUnique({ where: { id: c.req.param("id") } });
  if (!lead) return c.json({ success: false, message: "Solicitud no encontrada" }, 404);
  const { rows, seguimiento } = await refreshDelivery(c.env, [lead]);
  return c.json({ success: true, seguimiento, lead: serialize(rows[0]) });
});

// Descarga siempre como archivo (nunca se muestra en línea: un SVG o PDF del
// público no debe ejecutarse en el origen de la API).
leadsRouter.get("/:id/adjuntos/:n", requireAdmin, async (c) => {
  const prisma = await prismaClients.fetch(c.env.DB);
  const lead = await prisma.lead.findUnique({
    where: { id: c.req.param("id") },
    select: { adjuntos: true },
  });
  const adjunto = parseAdjuntos(lead?.adjuntos ?? null)[Number(c.req.param("n"))];
  if (!adjunto) return c.json({ success: false, message: "Archivo no encontrado" }, 404);
  const obj = await c.env.RECEIPTS_BUCKET.get(adjunto.key);
  if (!obj) return c.json({ success: false, message: "Archivo no encontrado" }, 404);

  const ascii = adjunto.name.replace(/[^\x20-\x7e]/g, "_");
  return new Response(obj.body, {
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(adjunto.name).replace(
        /['()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
      )}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox",
      "Cache-Control": "private, no-store",
    },
  });
});

leadsRouter.patch("/:id", requireAdmin, async (c) => {
  try {
    const { estado } = await c.req.json().catch(() => ({}));
    if (!(LEAD_ESTADOS as readonly string[]).includes(estado)) {
      return c.json({ success: false, message: "Estado inválido" }, 400);
    }
    const prisma = await prismaClients.fetch(c.env.DB);
    const lead = await prisma.lead.update({
      where: { id: c.req.param("id") },
      data: { estado },
    });
    return c.json({ success: true, lead: serialize(lead) });
  } catch (error: any) {
    if (error?.code === "P2025") {
      return c.json({ success: false, message: "Solicitud no encontrada" }, 404);
    }
    console.error("[Update Lead Error]", error);
    return c.json({ success: false, message: "Error actualizando la solicitud" }, 500);
  }
});

leadsRouter.delete("/:id", requireAdmin, async (c) => {
  try {
    const prisma = await prismaClients.fetch(c.env.DB);
    const lead = await prisma.lead.delete({ where: { id: c.req.param("id") } });
    const keys = parseAdjuntos(lead.adjuntos).map((a) => a.key);
    if (keys.length) await c.env.RECEIPTS_BUCKET.delete(keys).catch(() => {});
    return c.json({ success: true });
  } catch (error: any) {
    if (error?.code === "P2025") {
      return c.json({ success: false, message: "Solicitud no encontrada" }, 404);
    }
    console.error("[Delete Lead Error]", error);
    return c.json({ success: false, message: "Error eliminando la solicitud" }, 500);
  }
});

// Reenvía solo a los destinatarios que aún no lo recibieron.
leadsRouter.post("/:id/reenviar-correo", requireAdmin, async (c) => {
  try {
    const lead = await notifyAndRecord(c.env, c.req.param("id"), true);
    if (!lead) return c.json({ success: false, message: "Solicitud no encontrada" }, 404);
    return c.json({ success: true, lead: serialize(lead) });
  } catch (error: any) {
    console.error("[Resend Lead Error]", error);
    return c.json({ success: false, message: "No se pudo reenviar el correo" }, 500);
  }
});

export default leadsRouter;
