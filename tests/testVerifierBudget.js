// El mensaje al verificador nunca pasa del tope (num_ctx recorta en silencio), "lleva a x.html" no es pedido de una sola página
// y verifyCurrentState solo bloquea por lo propio del sitio, como verifyChange.
const assert = require("node:assert/strict");

process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
let lastUser = "";
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const messages = JSON.parse(options.body).messages;
  lastUser = messages.find(message => message.role === "user").content;
  const content = JSON.stringify({ approved: true, issues: [], review: "Todo bien.", verifiedTasks: [], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { verifyChange, verifyCurrentState, singlePageRequest, MAX_INSPECTION_CHARS } = require("../agente/changeVerifier");
const { SITE_ORIGIN } = require("../agente/browser");
const LIMIT = MAX_INSPECTION_CHARS + 2000; // + texto fijo del mensaje

const element = (tag, text) => ({ tag, id: null, className: "x", text, visible: true, background: "#ffffff", color: "#000000", fontSize: "16px", margin: "0px", padding: "0px", width: 1200 });
const snapshot = (title, nav, bodyChars = 12000) => ({
  title,
  headings: [{ tag: "h1", text: title }],
  bodyText: "lorem ipsum \"x\"\n".repeat(Math.ceil(bodyChars / 16)).slice(0, bodyChars),
  sections: [element("nav", nav), ...Array.from({ length: 49 }, (_, i) => element("section", `Sección ${i} ` + "t".repeat(240)))],
  links: Array.from({ length: 50 }, (_, i) => ({ ...element("a", nav + " enlace " + i), href: `p${i}.html` })),
  buttons: [], images: [], inputs: []
});
const page = (title, nav, bodyChars, failedRequests = [], browserErrors = []) =>
  ({ snapshot: snapshot(title, nav, bodyChars), browserErrors, failedRequests, shared: { nav } });
const inspection = pages => ({
  success: true,
  snapshot: Object.values(pages)[0].snapshot,
  pages,
  browserErrors: [],
  failedRequests: Object.entries(pages).flatMap(([file, p]) => p.failedRequests.map(request => ({ ...request, page: file })))
});
const site = (count, nav, bodyChars) => inspection(Object.fromEntries(Array.from({ length: count }, (_, i) =>
  [i ? `pagina-${i}.html` : "index.html", page(`Título ${i}`, nav, bodyChars)])));
const clientContent = "CONTENIDO OFICIAL DEL CLIENTE:\n" + "dato ".repeat(4000) + "\n\n";

async function main() {
  // a) 30 páginas grandes con el nav cambiado en todas.
  await verifyChange("Cambia el texto del enlace Contacto del menú por Escríbenos", site(30, "Contacto"), site(30, "Escríbenos"), clientContent);
  assert.ok(lastUser.length <= LIMIT, `mensaje de ${lastUser.length} caracteres`);
  assert.ok(lastUser.includes("SOLICITUD ORIGINAL"));
  const modified = lastUser.match(/PÁGINAS MODIFICADAS: (.*)/)[1].split(", ");
  assert.equal(modified.length, 30);
  assert.ok(lastUser.includes("Título 0"), "la primera página va en el mensaje");
  console.log(`✓ 30 páginas cambiadas: ${lastUser.length} caracteres`);

  // a2) 100 páginas con nombres largos: la lista de modificadas y las claves repetidas también entran en el tope.
  const longSite = nav => inspection(Object.fromEntries(Array.from({ length: 100 }, (_, i) =>
    [`blog/2025/articulo-sobre-mascotas-numero-${i}.html`, page(`Artículo ${i}`, nav)])));
  await verifyChange("Cambia el menú", longSite("Contacto"), longSite("Escríbenos"));
  assert.ok(lastUser.length <= LIMIT, `mensaje de ${lastUser.length} caracteres`);
  console.log(`✓ 100 páginas con nombres largos: ${lastUser.length} caracteres`);

  // b) Una sola página enorme: va recortada pero con su título y encabezados.
  await verifyChange("Cambia el menú", site(1, "Contacto", 300000), site(1, "Escríbenos", 300000));
  assert.ok(lastUser.length <= LIMIT, `mensaje de ${lastUser.length} caracteres`);
  assert.ok(lastUser.includes('"title":"Título 0"') && lastUser.includes('"headings":[{"tag":"h1","text":"Título 0"}]'));
  assert.ok(lastUser.includes("Escríbenos"), "el DESPUÉS lleva el cambio");
  console.log(`✓ Página de 300000 caracteres: ${lastUser.length} caracteres`);

  // b2) Un solo error de consola enorme no deja la página solo con el título.
  const noisy = site(1, "Escríbenos");
  noisy.pages["index.html"].browserErrors = ["E".repeat(70000)];
  await verifyChange("Cambia el menú", site(1, "Contacto"), noisy);
  assert.ok(lastUser.length <= LIMIT, `mensaje de ${lastUser.length} caracteres`);
  assert.ok(lastUser.split("INSPECCIÓN DESPUÉS")[1].includes("Escríbenos"), "el DESPUÉS lleva el nav cambiado");
  console.log("✓ Error de consola enorme: la página sigue llevando su contenido");

  // c) verifyCurrentState con 5 páginas nombradas y contenido grande.
  const current = site(8, "Contacto", 12000);
  const named = Object.keys(current.pages).slice(0, 5).join(", ");
  await verifyCurrentState(`Revisa el menú en ${named}`, current, clientContent);
  assert.ok(lastUser.length <= LIMIT, `mensaje de ${lastUser.length} caracteres`);
  assert.ok(Object.keys(current.pages).slice(0, 5).every(file => lastUser.includes(`"${file}"`)), "las 5 nombradas van");
  console.log(`✓ Estado actual con 5 páginas nombradas: ${lastUser.length} caracteres`);

  // d) singlePageRequest: un .html o página como destino de enlace no es pedido de una sola página.
  const PAGES = ["index.html", "contacto.html", "servicios.html", "servicios-12.html"];
  assert.equal(singlePageRequest("Cambia el enlace del menú que lleva a contacto.html para que diga Escríbenos", PAGES), false);
  assert.equal(singlePageRequest("Cambia el enlace del menú que lleva a la página de contacto para que diga Escríbenos", PAGES), false);
  assert.equal(singlePageRequest("En servicios.html cambia el título", PAGES), true);
  assert.equal(singlePageRequest("Cambia el título en /servicios-12.html.", PAGES), true);
  assert.equal(singlePageRequest("Cambia el footer de la página de contacto", PAGES), true);
  // "cambia la" / "para la" no son "a la" (destino de enlace).
  assert.equal(singlePageRequest("Cambia la página de inicio", PAGES), true);
  assert.equal(singlePageRequest("Cambia el footer para la página de contacto", PAGES), true);
  assert.equal(singlePageRequest("Cambia el footer (en contacto.html)", PAGES), true);
  assert.equal(singlePageRequest('Cambia el footer en "contacto.html"', PAGES), true);
  assert.equal(singlePageRequest("En el archivo contacto.html cambia el footer", PAGES), true);
  console.log("✓ singlePageRequest: 'lleva a ...' no es pedido de una página; 'en x.html' sí");

  // e) verifyCurrentState: lo externo y la consola no bloquean; un recurso propio o la inspección fallida sí.
  const external = { url: "https://www.googletagmanager.com/gtm.js", error: "net::ERR_NAME_NOT_RESOLVED" };
  let result = await verifyCurrentState("Revisa el título en index.html",
    inspection({ "index.html": page("Inicio", "Contacto", 100, [external], ["Uncaught ReferenceError: gtag is not defined"]) }));
  assert.equal(result.approved, true, result.issues.join(" | "));
  const own = { url: SITE_ORIGIN + "/img/logo.png", status: 404 };
  result = await verifyCurrentState("Revisa el título en index.html", inspection({ "index.html": page("Inicio", "Contacto", 100, [own]) }));
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.includes(own.url)), result.issues.join(" | "));
  const failed = inspection({ "index.html": page("Inicio", "Contacto", 100) });
  failed.success = false;
  result = await verifyCurrentState("Revisa el título en index.html", failed);
  assert.equal(result.approved, false);
  console.log("✓ Estado actual: externo y consola no bloquean; recurso propio e inspección fallida sí");

  console.log("\nRESULTADO: PRUEBA SUPERADA.");
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
