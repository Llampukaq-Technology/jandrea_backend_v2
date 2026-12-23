import { Hono } from "hono";
import { Bindings } from "../types/types";
import prismaClients from "../src/lib/prismaClients";
import { getCatalog } from "../src/erp/sync";
import { productUrl, STORE_URL } from "../src/lib/leadEmail";
import type { Product, ProductVariant } from "../src/erp/types";
import {
  EMAIL_RE,
  LIMITE_MSG,
  excedeLimite,
  notifyAndRecord,
  safeImage,
  str,
} from "./leads";

/**
 * Pedidos de la tienda (carrito → entrega → pago) y carritos compartidos.
 *
 *   POST /pedidos                   público: crea el pedido (Lead tipo PEDIDO, se ve en
 *                                   jandrea.art/leads), su carrito compartido y envía los correos
 *   GET  /pedidos/carrito/:serial   público: el carrito compartido (jandrea.art/carrito/<serial>),
 *                                   7 días desde que se creó
 *
 * Los precios, títulos, fotos y enlaces salen del catálogo, nunca del cliente:
 * el navegador solo manda qué producto, qué variante y cuántos.
 *
 * El pago en línea está en mantenimiento: el pedido queda "pendiente de pago"
 * y se coordina por WhatsApp.
 */
const pedidosRouter = new Hono<{ Bindings: Bindings }>();

export const VIGENCIA_DIAS = 7;
const VIGENCIA_MS = VIGENCIA_DIAS * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 60;
const MAX_CANTIDAD = 10000;
export const SERIAL_RE = /^\d{12}$/;

export const METODOS_ENTREGA = ["RETIRO", "ENVIO"] as const;
export type MetodoEntrega = (typeof METODOS_ENTREGA)[number];

/** Retiro en el local (mismo texto que la política de envíos). */
export const LOCAL_RETIRO = "Tumbaco, Quito - Ecuador";

export interface PedidoItem {
  productoId: string;
  identificador: string | null;
  title: string;
  url: string | null;
  imageSrc: string | null;
  variantIndex: number;
  variantLabel: string | null;
  quantity: number;
  /** Precio por unidad de la variante. */
  unitPrice: number;
  /** Precio por 12 unidades, si la variante lo tiene. */
  precioDocena: number | null;
  /** Total de la línea (con precio por docena cuando aplica). */
  total: number;
  notes: string | null;
}

export interface Entrega {
  metodo: MetodoEntrega;
  provincia: string | null;
  ciudad: string | null;
  direccion: string | null;
  referencia: string | null;
}

/** Lo que muestra jandrea.art/carrito/<serial> (CarritoCompartido.datos). */
export interface CarritoCompartido {
  serial: string;
  pedido: string;
  createdAt: string;
  expiresAt: string;
  cliente: { nombre: string; telefono: string; email: string | null; cedulaRuc: string | null };
  entrega: Entrega;
  items: PedidoItem[];
  unidades: number;
  subtotal: number;
  /** El envío lo confirma el equipo (depende de destino, peso y transportista). */
  envio: "POR_CONFIRMAR" | "GRATIS";
  /** Sin pago en línea: siempre PENDIENTE hasta coordinarlo por WhatsApp. */
  pago: "PENDIENTE";
  notas: string | null;
}

// ─── Precios ────────────────────────────────────────────────────────────────

export const redondear = (n: number) => Math.round(n * 100) / 100;

/**
 * Total de una línea: precio por unidad × cantidad. Si la variante tiene
 * precio por docena (y es más barato que 12 unidades sueltas), cada docena
 * completa va a ese precio y el resto, por unidad.
 */
export function totalLinea(unitPrice: number, precioDocena: number | null, quantity: number): number {
  if (precioDocena && precioDocena > 0 && quantity >= 12 && precioDocena < unitPrice * 12) {
    const docenas = Math.floor(quantity / 12);
    return redondear(docenas * precioDocena + (quantity - docenas * 12) * unitPrice);
  }
  return redondear(unitPrice * quantity);
}

const primeraFoto = (p: Product, v: ProductVariant | undefined): string | null => {
  const src = v?.images.find((i) => !i.isVideo)?.src ?? p.variants[0]?.images.find((i) => !i.isVideo)?.src;
  return safeImage(src ?? null);
};

// ─── Serial ─────────────────────────────────────────────────────────────────

/**
 * 12 dígitos aleatorios (no secuenciales): 10^12 combinaciones, así que no
 * se puede dar con un carrito probando números.
 */
export function nuevoSerial(): string {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  // 52 bits aleatorios; el sesgo del módulo sobre 10^12 es despreciable.
  const n = (BigInt(buf[0] & 0xfffff) << 32n) | BigInt(buf[1]);
  return (n % 1_000_000_000_000n).toString().padStart(12, "0");
}

// ─── Validación ─────────────────────────────────────────────────────────────

type Parsed =
  | {
      ok: true;
      data: {
        cliente: CarritoCompartido["cliente"];
        entrega: Entrega;
        notas: string | null;
        items: { productoId: string; variantIndex: number; variantLabel: string | null; quantity: number; notes: string | null }[];
      };
    }
  | { ok: false; message: string; field?: string };

export function parsePedido(body: any): Parsed {
  const nombre = str(body?.cliente?.nombre, 120);
  const telefono = str(body?.cliente?.telefono, 30);
  const email = str(body?.cliente?.email, 160).toLowerCase();
  const cedulaRuc = str(body?.cliente?.cedulaRuc, 20).replace(/\D/g, "");

  if (nombre.length < 2) return { ok: false, field: "nombre", message: "Ingresa tu nombre" };
  const phoneDigits = telefono.replace(/\D/g, "");
  if (phoneDigits.length < 7 || phoneDigits.length > 15) {
    return { ok: false, field: "telefono", message: "Ingresa un número de teléfono válido" };
  }
  if (email && !EMAIL_RE.test(email)) {
    return { ok: false, field: "email", message: "El correo electrónico no es válido" };
  }
  if (cedulaRuc && cedulaRuc.length !== 10 && cedulaRuc.length !== 13) {
    return { ok: false, field: "cedulaRuc", message: "Ingresa una cédula (10 dígitos) o RUC (13 dígitos)" };
  }

  const metodo = str(body?.entrega?.metodo, 10) as MetodoEntrega;
  if (!(METODOS_ENTREGA as readonly string[]).includes(metodo)) {
    return { ok: false, field: "metodo", message: "Elige cómo quieres recibir tu pedido" };
  }
  const provincia = str(body?.entrega?.provincia, 60);
  const ciudad = str(body?.entrega?.ciudad, 80);
  const direccion = str(body?.entrega?.direccion, 300);
  const referencia = str(body?.entrega?.referencia, 200);
  if (metodo === "ENVIO") {
    if (provincia.length < 3) return { ok: false, field: "provincia", message: "Elige la provincia" };
    if (ciudad.length < 2) return { ok: false, field: "ciudad", message: "Ingresa la ciudad" };
    if (direccion.length < 5) return { ok: false, field: "direccion", message: "Ingresa la dirección de entrega" };
  }

  const raw: any[] = Array.isArray(body?.items) ? body.items : [];
  if (!raw.length) return { ok: false, message: "Tu carrito está vacío" };
  if (raw.length > MAX_ITEMS) return { ok: false, message: `Máximo ${MAX_ITEMS} productos por pedido` };
  const items = raw.map((it) => {
    const qty = Math.floor(Number(it?.quantity));
    return {
      productoId: str(it?.productoId, 80),
      variantIndex: Math.max(0, Math.floor(Number(it?.variantIndex)) || 0),
      variantLabel: str(it?.variantLabel, 120) || null,
      quantity: Number.isFinite(qty) ? Math.min(Math.max(qty, 1), MAX_CANTIDAD) : 1,
      notes: str(it?.notes, 1000) || null,
    };
  });

  return {
    ok: true,
    data: {
      cliente: { nombre, telefono, email: email || null, cedulaRuc: cedulaRuc || null },
      entrega:
        metodo === "ENVIO"
          ? { metodo, provincia, ciudad, direccion, referencia: referencia || null }
          : { metodo, provincia: null, ciudad: null, direccion: null, referencia: null },
      notas: str(body?.notas, 2000) || null,
      items,
    },
  };
}

/** Con el catálogo: precios, títulos y fotos reales. Rechaza agotados y productos que ya no existen. */
export function preciosDelCatalogo(
  byId: Map<string, Product>,
  items: Extract<Parsed, { ok: true }>["data"]["items"]
): { ok: true; items: PedidoItem[] } | { ok: false; message: string } {
  const out: PedidoItem[] = [];
  for (const it of items) {
    const p = byId.get(it.productoId);
    if (!p || p.isPrivate) {
      return { ok: false, message: "Uno de los productos de tu carrito ya no está disponible. Actualiza la página." };
    }
    if (p.inStock === false) return { ok: false, message: `"${p.title}" está agotado. Quítalo del carrito para continuar.` };
    const v = p.variants[it.variantIndex] ?? p.variants[0];
    const unitPrice = redondear(Number(v?.price ?? p.price) || 0);
    if (unitPrice <= 0) {
      return { ok: false, message: `"${p.title}" no tiene precio publicado. Consúltanos por WhatsApp.` };
    }
    const precioDocena = v?.precioDocena ? redondear(Number(v.precioDocena)) : null;
    out.push({
      productoId: p.id,
      identificador: p.identificador ?? null,
      title: p.title,
      url: p.title ? productUrl(p.title) : null,
      imageSrc: primeraFoto(p, v),
      variantIndex: p.variants[it.variantIndex] ? it.variantIndex : 0,
      variantLabel: it.variantLabel,
      quantity: it.quantity,
      unitPrice,
      precioDocena,
      total: totalLinea(unitPrice, precioDocena, it.quantity),
      notes: it.notes,
    });
  }
  return { ok: true, items: out };
}

export const textoEntrega = (e: Entrega) =>
  e.metodo === "RETIRO"
    ? `Retiro en el local (${LOCAL_RETIRO})`
    : [e.direccion, e.ciudad, e.provincia].filter(Boolean).join(", ") +
      (e.referencia ? ` · Referencia: ${e.referencia}` : "");

export const carritoUrl = (serial: string) => `${STORE_URL}/carrito/${serial}`;

/** Resumen que va en Lead.notas: lo lee el panel /leads y el correo al equipo. */
export function notasDelPedido(c: CarritoCompartido): string {
  return [
    `Entrega: ${c.entrega.metodo === "RETIRO" ? "Retiro en el local" : "Envío a domicilio"}`,
    `Dirección: ${textoEntrega(c.entrega)}`,
    `Subtotal: $${c.subtotal.toFixed(2)} · Envío: ${c.envio === "GRATIS" ? "sin costo" : "por confirmar"}`,
    "Pago: pendiente (pago en línea en mantenimiento, se coordina por WhatsApp)",
    `Carrito: ${carritoUrl(c.serial)} (válido hasta ${c.expiresAt.slice(0, 10)})`,
    c.notas ? `Notas del cliente:\n${c.notas}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2000);
}

// ─── Límite de consultas de carritos ────────────────────────────────────────
// Por instancia del Worker (en memoria): frena a quien pruebe códigos seguidos.
// Con 10^12 códigos no hace falta más para que no se puedan adivinar.
const CONSULTAS_VENTANA_MS = 10 * 60 * 1000;
const CONSULTAS_MAX = 60;
const consultas = new Map<string, { desde: number; n: number }>();
function demasiadasConsultas(ip: string | null): boolean {
  if (!ip) return false;
  const now = Date.now();
  const r = consultas.get(ip);
  if (!r || now - r.desde > CONSULTAS_VENTANA_MS) {
    if (consultas.size > 5000) consultas.clear();
    consultas.set(ip, { desde: now, n: 1 });
    return false;
  }
  r.n++;
  return r.n > CONSULTAS_MAX;
}

// ─── Rutas ──────────────────────────────────────────────────────────────────

pedidosRouter.post("/", async (c) => {
  try {
    const body = await c.req.json().catch(() => null);
    if (!body) return c.json({ success: false, message: "Solicitud inválida" }, 400);
    // Honeypot: campo oculto que solo rellenan los bots.
    if (str(body.website, 200)) return c.json({ success: true, id: null });

    const parsed = parsePedido(body);
    if (!parsed.ok) return c.json({ success: false, message: parsed.message, field: parsed.field }, 400);

    const prisma = await prismaClients.fetch(c.env.DB);
    const ip = c.req.header("cf-connecting-ip") || null;
    if (await excedeLimite(prisma, ip)) return c.json({ success: false, message: LIMITE_MSG }, 429);

    const { byId } = await getCatalog(c.env);
    const priced = preciosDelCatalogo(byId, parsed.data.items);
    if (!priced.ok) return c.json({ success: false, message: priced.message, field: "items" }, 409);

    const { cliente, entrega, notas } = parsed.data;
    const items = priced.items;
    const now = new Date();
    const subtotal = redondear(items.reduce((n, i) => n + i.total, 0));
    const unidades = items.reduce((n, i) => n + i.quantity, 0);

    const lead = await prisma.lead.create({
      data: {
        tipo: "PEDIDO",
        nombre: cliente.nombre,
        email: cliente.email,
        telefono: cliente.telefono,
        cedulaRuc: cliente.cedulaRuc,
        direccion: textoEntrega(entrega),
        notas: null,
        items: JSON.stringify(items),
        totalItems: unidades,
        ip,
      },
    });

    // Serial único: se reintenta si (muy raro) ya existe.
    const expiresAt = new Date(now.getTime() + VIGENCIA_MS).toISOString();
    let carrito: CarritoCompartido | null = null;
    for (let intento = 0; intento < 5 && !carrito; intento++) {
      const datos: CarritoCompartido = {
        serial: nuevoSerial(),
        pedido: lead.id.slice(-8).toUpperCase(),
        createdAt: now.toISOString(),
        expiresAt,
        cliente,
        entrega,
        items,
        unidades,
        subtotal,
        envio: entrega.metodo === "RETIRO" ? "GRATIS" : "POR_CONFIRMAR",
        pago: "PENDIENTE",
        notas,
      };
      const res = await c.env.DB.prepare(
        `INSERT OR IGNORE INTO "CarritoCompartido" ("serial", "leadId", "datos", "createdAt", "expiresAt") VALUES (?, ?, ?, ?, ?)`
      )
        .bind(datos.serial, lead.id, JSON.stringify(datos), datos.createdAt, expiresAt)
        .run();
      if (res.meta.changes === 1) carrito = datos;
    }
    if (!carrito) throw new Error("No se pudo generar un serial único");

    await prisma.lead.update({ where: { id: lead.id }, data: { notas: notasDelPedido(carrito) } });

    // Correos y limpieza de carritos vencidos: no bloquean la respuesta.
    c.executionCtx.waitUntil(
      Promise.allSettled([
        notifyAndRecord(c.env, lead.id),
        c.env.DB.prepare(`DELETE FROM "CarritoCompartido" WHERE "expiresAt" < ?`).bind(now.toISOString()).run(),
      ]).then((r) => r.forEach((x) => x.status === "rejected" && console.error("[Pedido post]", lead.id, x.reason)))
    );

    return c.json(
      {
        success: true,
        id: lead.id,
        pedido: carrito.pedido,
        serial: carrito.serial,
        url: carritoUrl(carrito.serial),
        expiresAt,
        subtotal,
      },
      201
    );
  } catch (error: any) {
    console.error("[Create Pedido Error]", error);
    return c.json({ success: false, message: "No pudimos registrar tu pedido. Intenta de nuevo." }, 500);
  }
});

pedidosRouter.get("/carrito/:serial", async (c) => {
  const serial = c.req.param("serial");
  if (!SERIAL_RE.test(serial)) return c.json({ success: false, message: "Carrito no encontrado" }, 404);
  if (demasiadasConsultas(c.req.header("cf-connecting-ip") || null)) {
    return c.json({ success: false, message: "Demasiadas consultas. Intenta en unos minutos." }, 429);
  }
  const row = await c.env.DB.prepare(`SELECT "datos", "expiresAt" FROM "CarritoCompartido" WHERE "serial" = ?`)
    .bind(serial)
    .first<{ datos: string; expiresAt: string }>();
  c.header("Cache-Control", "no-store");
  c.header("X-Robots-Tag", "noindex");
  if (!row) return c.json({ success: false, message: "Carrito no encontrado" }, 404);
  if (Date.parse(row.expiresAt) <= Date.now()) {
    return c.json({ success: false, expired: true, expiresAt: row.expiresAt, message: "Este carrito venció" }, 410);
  }
  return c.json({ success: true, carrito: JSON.parse(row.datos) as CarritoCompartido });
});

export default pedidosRouter;
