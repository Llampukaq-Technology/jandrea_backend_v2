import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanRichText } from "../src/erp/richText";

const url = (s: string | null) => (s && /^https:/.test(s) ? s : null);
const clean = (s: string | null) => cleanRichText(s, url);

test("ficha del editor de ERPNext: sin marcas del editor y con encabezado de tabla", () => {
  assert.equal(
    clean(
      '<div class="ql-editor read-mode"><h2>Corte</h2><table class="table table-bordered"><tbody><tr><td data-row="1"><strong>Material</strong></td><td data-row="1"><strong>Color</strong></td></tr><tr><td data-row="2">MDF</td><td data-row="2"><strong>3 mm</strong></td></tr></tbody></table><ul><li data-list="bullet"><span class="ql-ui" contenteditable="false"></span><strong>Corte</strong> — minutos</li></ul><p><br></p></div>'
    ),
    "<h2>Corte</h2><table><thead><tr><th>Material</th><th>Color</th></tr></thead><tbody><tr><td>MDF</td><td><strong>3 mm</strong></td></tr></tbody></table><ul><li><strong>Corte</strong> — minutos</li></ul>"
  );
});

test("sin contenido no hay ficha", () => {
  for (const v of [null, "", '<div class="ql-editor read-mode"><p><br></p></div>']) assert.equal(clean(v), null);
});

test("no deja pasar código ni etiquetas sin cerrar", () => {
  assert.equal(clean('<p onclick="x()">a<script>alert(1)</script></p>'), "<p>a</p>");
  assert.equal(clean('<a href="javascript:alert(1)">b</a>'), "<a>b</a>");
  assert.equal(clean('<img src="x" onerror="alert(1)">c'), "c");
  assert.equal(clean("<p>2 < 3 <strong>d"), "<p>2 &lt; 3 <strong>d</strong></p>");
  assert.equal(clean("</section></p><p>e</p>"), "<p>e</p>");
  assert.doesNotMatch(clean('<scr<script></script>ipt>alert(1)</script><p>f</p>') ?? "", /<script/i);
});

test("ficha escrita en Markdown", () => {
  const md =
    '## Botón\n\n> Con clip.\n\n### Datos\n\n| Característica | Detalle |\n|:--|:--|\n| Diámetro | **58 mm** |\n| Código | `BUT996` |\n\n![Plano](https://a.test/x.png)\n\n*Medidas en mm.*\n\n### Usos\n- **Ropa** — gorras.\n- Bolsos\n\n**Ideal para:** eventos.\n';
  assert.equal(
    clean(md),
    '<h2>Botón</h2><blockquote>Con clip.</blockquote><h3>Datos</h3><table><thead><tr><th>Característica</th><th>Detalle</th></tr></thead><tbody><tr><td>Diámetro</td><td><strong>58 mm</strong></td></tr><tr><td>Código</td><td><code>BUT996</code></td></tr></tbody></table><p><img src="https://a.test/x.png" alt="Plano" loading="lazy"></p><p><em>Medidas en mm.</em></p><h3>Usos</h3><ul><li><strong>Ropa</strong> — gorras.</li><li>Bolsos</li></ul><p><strong>Ideal para:</strong> eventos.</p>'
  );
  assert.equal(clean("[x](javascript:alert(1)) <script>alert(1)</script>")?.includes("<script"), false);
});
