/** Atributos de ERPNext → producto de la tienda. Datos copiados del ERP (22-dic-2026). */
import assert from "node:assert/strict";
import { test } from "node:test";
import { transform } from "../src/erp/transform";
import type { ErpData, ErpItem } from "../src/erp/types";

const item = (name: string, extra: Partial<ErpItem> = {}): ErpItem => ({
  name,
  item_name: `Producto ${name}`,
  item_group: "Utilitario - Jandrea",
  variant_of: null,
  has_variants: 0,
  description: null,
  standard_rate: 1,
  custom_precio_base: 2,
  creation: "2026-12-20 10:00:00",
  modified: "2026-12-20 10:00:00",
  _user_tags: null,
  image: "https://example.com/a.jpg",
  custom_imagen_2: null,
  custom_imagen_3: null,
  custom_imagen_4: null,
  ...extra,
});

/** Filas [atributo, valor, idx], en el orden desordenado en que las devuelve Frappe. */
const rows = (name: string, list: [string, string | null, number][]) =>
  list.map(([attribute, value, fila]) => ({ name, attribute: `${attribute} - Jandrea`, value, fila }));

const run = (items: ErpItem[], attributes: ErpData["attributes"], image: string | null = null) =>
  transform(
    {
      items,
      attributes,
      files: [],
      prices: [],
      banners: [],
      catalogs: [],
      groups: [
        { name: "Utilitario - Jandrea", is_group: 0, image, website_title: null, description: null, weightage: 0 },
      ],
    },
    { empresa: "Jandrea", fileUrl: (v) => v, knownTags: [], now: new Date("2026-12-22T12:00:00Z") }
  );

test("por0160 conserva sus cuatro colores, en el orden de la tabla", () => {
  const { products } = run(
    [item("por0160")],
    rows("por0160", [
      ["Tipo de producto", "Porta celular", 8],
      ["Ideal para", "Papá", 9],
      ["Largo", "20", 1],
      ["Color", "Crudo", 4],
      ["Color", "Cedro natural", 6],
      ["Color", "Blanco", 5],
      ["Color", "Negro", 7],
    ])
  );
  const [p] = products;
  assert.deepEqual(p.colores, ["Crudo", "Blanco", "Cedro natural", "Negro"]);
  assert.deepEqual(p.variants[0].colors.map((c) => c.name), ["Negro"], "la ficha no cambia");
  assert.equal(p.variants[0].sizes_x, 20);
});

test("Ideal para es una lista y ni él ni Tipo salen como texto de la opción", () => {
  const { products } = run(
    [item("por0016")],
    rows("por0016", [
      ["Ideal para", "Oficina", 10],
      ["Ideal para", "Papá", 9],
      ["Tipo de producto", "Porta celular", 8],
      ["Material", "MDF", 11],
    ])
  );
  assert.equal(products[0].tipo, "Porta celular");
  assert.deepEqual(products[0].idealPara, ["Papá", "Oficina"]);
  assert.equal(products[0].variants[0].description, "MDF");
});

test("lap002: un solo producto, con Tipo e Ideal para del padre y sin el color vacío", () => {
  const { products } = run(
    [
      item("lap002", { has_variants: 1 }),
      item("lap002-BLANCO", { variant_of: "lap002", standard_rate: 2.1 }),
      item("lap002-CEREZO", { variant_of: "lap002", standard_rate: 4.1, creation: "2026-12-20 10:01:00" }),
    ],
    [
      ...rows("lap002", [["Color", null, 1], ["Tipo de producto", "Soporte", 2], ["Ideal para", "Oficina", 3]]),
      ...rows("lap002-BLANCO", [["Color", "Blanco", 1]]),
      ...rows("lap002-CEREZO", [["Color", "Cerezo", 1]]),
    ]
  );
  assert.equal(products.length, 1);
  assert.equal(products[0].tipo, "Soporte");
  assert.deepEqual(products[0].idealPara, ["Oficina"]);
  assert.deepEqual(products[0].variants.map((v) => v.colors.map((c) => c.name)), [["Blanco"], ["Cerezo"]]);
  assert.deepEqual(products[0].variants.map((v) => v.description), [null, null]);
});

test("un producto sin atributos queda sin clasificar", () => {
  const { products } = run([item("x1")], []);
  assert.equal(products[0].tipo, null);
  assert.deepEqual(products[0].idealPara, []);
});

test("la foto de la categoría solo viene del Item Group", () => {
  assert.equal(run([item("x1")], []).categories[0].foto, null);
  assert.equal(run([item("x1")], [], "https://example.com/g.jpg").categories[0].foto, "https://example.com/g.jpg");
});

test("por0016: Ideal para guarda todas las filas repetidas, en orden", () => {
  const { products } = run(
    [item("por0016")],
    rows("por0016", [
      ["Ideal para", "Oficina", 10],
      ["Tipo de producto", "Porta celular", 8],
      ["Ideal para", "Papá", 9],
    ])
  );
  assert.equal(products[0].tipo, "Porta celular");
  assert.deepEqual(products[0].idealPara, ["Papá", "Oficina"]);
});
