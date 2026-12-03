// Regla determinista de verifyChange: un recurso que deja de cargar tras el cambio se rechaza, diga lo que diga el modelo.
const assert = require("node:assert/strict");

process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
let modelCalls = 0;
// Ollama simulado: el verificador aprueba, salvo que modelVerdict diga otra cosa (caso 5).
let modelVerdict = { approved: true, issues: [] };
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const [{ content: prompt }] = JSON.parse(options.body).messages;
  if (!prompt.includes("verificador independiente")) throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
  modelCalls++;
  const content = JSON.stringify({ ...modelVerdict, review: "Todo bien.", verifiedTasks: ["Cambiar imagen"], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { verifyChange } = require("../agente/changeVerifier");

const { SITE_ORIGIN } = require("../agente/browser");
const base = SITE_ORIGIN + "/";
const snapshot = (title, img) => ({ title, headings: [{ tag: "h1", text: title }], sections: [], bodyText: title, images: [img] });
const page = (title, img, failedRequests = []) => ({ snapshot: snapshot(title, img), browserErrors: [], failedRequests, shared: {} });
// Misma forma que inspectSite en browser.js: pages + snapshot de la primera + failedRequests con page.
const inspection = pages => ({
  success: true,
  snapshot: Object.values(pages)[0].snapshot,
  pages,
  browserErrors: [],
  failedRequests: Object.entries(pages).flatMap(([file, p]) => p.failedRequests.map(request => ({ ...request, page: file })))
});
const missing = file => ({ url: base + file, status: 404 });

async function main() {
  // 1. Recurso nuevo que no carga.
  const before = inspection({ "index.html": page("Inicio", "img/logo.png"), "servicios.html": page("Servicios", "img/logo.png") });
  let result = await verifyChange("Cambia la imagen de inicio", before,
    inspection({ "index.html": page("Inicio", "img/nueva.png", [missing("img/nueva.png")]), "servicios.html": page("Servicios", "img/logo.png") }));
  assert.equal(modelCalls, 1);
  assert.equal(result.approved, false, "el modelo aprobó, pero la regla debe rechazar");
  assert.equal(result.issues.length, 1, result.issues.join(" | "));
  assert.ok(result.issues[0].includes("No carga en el navegador") && result.issues[0].includes(base + "img/nueva.png"), result.issues[0]);
  console.log("✓ Recurso nuevo que no carga: rechazado aunque el modelo apruebe");

  // 2. El mismo recurso ya fallaba antes: no bloquea.
  const broken = () => inspection({ "index.html": page("Inicio", "img/rota.png", [missing("img/rota.png")]) });
  const beforeBroken = broken();
  const afterBroken = broken();
  afterBroken.pages["index.html"].snapshot.title = afterBroken.snapshot.title = "Inicio nuevo";
  result = await verifyChange("Cambia el título", beforeBroken, afterBroken);
  assert.equal(modelCalls, 2, "el modelo se consulta igual");
  assert.equal(result.approved, true, result.issues.join(" | "));
  assert.deepEqual(result.issues, []);
  console.log("✓ Recurso que ya fallaba antes: no bloquea");

  // 3. Un fallo que ya existía en otra página no tapa uno nuevo en esta (clave página+url).
  const beforeOther = inspection({ "index.html": page("Inicio", "img/logo.png"), "servicios.html": page("Servicios", "img/x.png", [missing("img/x.png")]) });
  result = await verifyChange("Cambia la imagen de inicio", beforeOther,
    inspection({ "index.html": page("Inicio", "img/x.png", [missing("img/x.png")]), "servicios.html": page("Servicios", "img/x.png", [missing("img/x.png")]) }));
  assert.equal(result.approved, false);
  assert.equal(result.issues.length, 1, result.issues.join(" | "));
  assert.match(result.issues[0], /img\/x\.png/);
  console.log("✓ Un fallo previo en otra página no tapa el nuevo");

  // 4. Enlace nuevo a una página inexistente: mensaje de enlace roto.
  result = await verifyChange("Agrega un enlace a precios", before,
    inspection({ "index.html": page("Inicio", "img/logo.png", [{ url: "precios.html", error: "Enlace a una página que no existe" }]), "servicios.html": page("Servicios", "img/logo.png") }));
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.startsWith("Enlace roto en index.html: precios.html")), result.issues.join(" | "));
  console.log("✓ Enlace nuevo a página inexistente: mensaje de enlace roto");

  // 5. Si el modelo ya rechazó, sus issues se conservan y la regla agrega el suyo.
  modelVerdict = { approved: false, issues: ["Falta el texto pedido."] };
  result = await verifyChange("Cambia la imagen de inicio", before,
    inspection({ "index.html": page("Inicio", "img/nueva.png", [missing("img/nueva.png")]), "servicios.html": page("Servicios", "img/logo.png") }));
  modelVerdict = { approved: true, issues: [] };
  assert.equal(result.approved, false);
  assert.equal(result.issues[0], "Falta el texto pedido.");
  assert.ok(result.issues.some(issue => issue.includes(base + "img/nueva.png")), result.issues.join(" | "));
  console.log("✓ Los issues del modelo se conservan y se suma el de la regla");

  // 6. Un enlace roto que ya existía no bloquea; una inspección previa sin failedRequests tampoco rompe la regla.
  const roto = () => inspection({ "index.html": page("Inicio", "img/logo.png", [{ url: "precios.html", error: "Enlace a una página que no existe" }]) });
  const afterRoto = roto();
  afterRoto.pages["index.html"].snapshot.title = afterRoto.snapshot.title = "Inicio nuevo";
  result = await verifyChange("Cambia el título", roto(), afterRoto);
  assert.equal(result.approved, true, result.issues.join(" | "));
  result = await verifyChange("Cambia la imagen de inicio", { ...before, failedRequests: undefined },
    inspection({ "index.html": page("Inicio", "img/nueva.png", [missing("img/nueva.png")]), "servicios.html": page("Servicios", "img/logo.png") }));
  assert.equal(result.approved, false);
  console.log("✓ Enlace roto previo no bloquea; sin failedRequests previo la regla sigue funcionando");

  // 7. Un CDN externo que falla (red intermitente) no rechaza; un recurso propio que falla sí.
  const cdn = { url: "https://cdn.example.com/lib.css", error: "net::ERR_NAME_NOT_RESOLVED" };
  const font = { url: "https://fonts.example.com/a.woff2", status: 503 };
  const afterCdn = inspection({ "index.html": page("Inicio nuevo", "img/logo.png", [cdn, font]), "servicios.html": page("Servicios", "img/logo.png") });
  result = await verifyChange("Cambia el título", before, afterCdn);
  assert.equal(result.approved, true, result.issues.join(" | "));
  afterCdn.pages["index.html"].failedRequests.push(missing("css/nuevo.css"));
  afterCdn.failedRequests.push({ ...missing("css/nuevo.css"), page: "index.html" });
  result = await verifyChange("Cambia el título", before, afterCdn);
  assert.equal(result.approved, false);
  assert.equal(result.issues.length, 1, result.issues.join(" | "));
  assert.ok(result.issues[0].includes(base + "css/nuevo.css"), result.issues[0]);
  console.log("✓ Recurso externo que falla no rechaza; uno propio sí");

  // 8. Una subpágina que cargaba y tras el cambio ya no: rechazo determinista.
  const afterDown = inspection({ "index.html": page("Inicio nuevo", "img/logo.png"), "servicios.html": page("Servicios", "img/logo.png") });
  afterDown.pages["servicios.html"] = { snapshot: null, browserErrors: ["No se pudo cargar la página: timeout"], failedRequests: [], shared: {} };
  result = await verifyChange("Cambia el título", before, afterDown);
  assert.equal(result.approved, false);
  assert.ok(result.issues.includes("servicios.html dejó de cargar tras el cambio."), result.issues.join(" | "));
  console.log("✓ Subpágina que deja de cargar: rechazada");

  // 9. "solo" no apaga la revisión de header/nav/footer.
  const withFooter = (title, footer) => ({ ...page(title, "img/logo.png"), shared: { footer } });
  const beforeFooter = inspection({ "index.html": withFooter("Inicio", "Tel 1"), "servicios.html": withFooter("Servicios", "Tel 1") });
  result = await verifyChange("Cambia solo el color del footer", beforeFooter,
    inspection({ "index.html": withFooter("Inicio", "Tel 2"), "servicios.html": withFooter("Servicios", "Tel 1") }));
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.startsWith("El <footer> cambió en index.html")), result.issues.join(" | "));
  console.log("✓ 'cambia solo el color' sigue revisando el footer de las demás páginas");
}

main()
  .catch(error => {
    console.error("✗", error);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = originalFetch;
  });
