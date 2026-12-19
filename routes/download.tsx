import { Hono } from "hono";
import { Bindings } from "../types/types";
import { formatWords } from "../src/blog/markdown";
import { getCatalog } from "../src/erp/sync";

const downloadRouter = new Hono<{ Bindings: Bindings }>();

// Función para convertir datos a formato CSV
function convertirACSV(data: any[]): string {
  if (data.length === 0) return "";

  // Cabeceras del CSV
  const headers = [
    "id",
    "title",
    "description",
    "price",
    "condition",
    "link",
    "image_link",
    "availability",
    "brand",
  ];

  // Crear línea de cabeceras - TODAS con comillas
  const csvHeaders = headers.map((h) => `"${h}"`).join(",");

  // Crear líneas de datos - TODOS los valores con comillas
  const csvRows = data.map((row) => {
    return headers
      .map((header) => {
        const value = row[header] || "";
        const stringValue = String(value);
        // Escapar comillas dobles duplicándolas y siempre envolver en comillas
        const escapedValue = stringValue.replace(/"/g, '""');
        return `"${escapedValue}"`;
      })
      .join(",");
  });

  return [csvHeaders, ...csvRows].join("\n");
}

/** Una fila por opción del producto (formato de catálogo de Google / Meta). */
async function productRows(env: Bindings) {
  const { products } = await getCatalog(env);
  return products.flatMap((p) =>
    p.variants.map((v) => ({
      id: p.identificador,
      title: p.title,
      description: p.description,
      price: `${v.price} USD`,
      condition: "new",
      link: `https://jandrea.art/producto/${formatWords(p.title)}`,
      image_link: v.images[0]?.src || "",
      availability: p.inStock ? "in stock" : "out of stock",
      brand: "Jandrea art",
    }))
  );
}

// Endpoint para descargar productos en formato CSV
downloadRouter.get("/download", async (c) => {
  const csv = convertirACSV(await productRows(c.env));
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="productos_${
        new Date().toISOString().split("T")[0]
      }.csv"`,
    },
  });
});

// Endpoint alternativo para obtener productos en formato JSON (para previsualización)
downloadRouter.get("/products/preview", async (c) => {
  const productos = await productRows(c.env);
  return c.json({ success: true, total: productos.length, productos });
});

export default downloadRouter;
