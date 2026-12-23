/** Sincronización con ERPNext y R2 simulados. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { getCatalog, syncFromErp, syncIfChanged } from "../src/erp/sync";
import { productRedirects } from "../src/erp/redirects";
import type { Bindings } from "../types/types";

test("renombrar en ERPNext sincroniza, pide un build y redirige; sin cambios no hace nada", async () => {
  const store = new Map<string, string>();
  let name = "Caja organizador";
  let modified = "2026-12-22 04:00:00";
  let lecturas = 0;
  let builds = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (url === "https://hook.test/") return builds++, new Response("{}");
    const q = JSON.parse(init.body as string);
    let message: unknown[] = [];
    if (q.limit_page_length === 1) message = q.doctype === "Item" ? [{ modified }] : [];
    else if (q.doctype === "Item Group")
      message = [{ name: "Utilitario - Jandrea", is_group: 0, image: null, website_title: null, description: null, weightage: 0 }];
    else if (q.doctype === "Item" && q.fields.includes("item_name")) {
      lecturas++;
      message = [
        {
          name: "pro 002", item_name: name, item_group: "Utilitario - Jandrea", variant_of: null, has_variants: 0,
          description: null, standard_rate: 5, custom_precio_base: 0, creation: "2026-01-01 00:00:00", modified,
          _user_tags: null, image: "https://example.com/a.jpg", custom_imagen_2: null, custom_imagen_3: null, custom_imagen_4: null,
        },
      ];
    }
    return Response.json({ message });
  }) as unknown as typeof fetch;
  const env = {
    ERP_ENDPOINT: "https://erp.test", ERP_KEY: "a:b", PAGES_DEPLOY_HOOK_URL: "https://hook.test/",
    DB: { prepare: () => ({ all: async () => ({ results: [] }) }) },
    MY_BUCKET: {
      get: async (k: string) =>
        store.has(k) ? { etag: "x", body: true, json: async () => JSON.parse(store.get(k)!) } : null,
      put: async (k: string, v: string) => void store.set(k, v),
    },
  } as unknown as Bindings;

  await syncFromErp(env, "cron");
  assert.deepEqual([lecturas, builds], [1, 1]);
  assert.equal(await syncIfChanged(env), null);
  assert.deepEqual([lecturas, builds], [1, 1], "sin cambios no se lee el catálogo");

  name = "Caja organizador para escritorio";
  modified = "2026-12-22 22:30:38";
  assert.equal((await syncIfChanged(env))?.ok, true);
  assert.deepEqual([lecturas, builds], [2, 2]);
  assert.ok(
    productRedirects(await getCatalog(env)).some(
      (r) => r.from === "/producto/caja-organizador" && r.to === "/producto/caja-organizador-para-escritorio"
    )
  );
});
