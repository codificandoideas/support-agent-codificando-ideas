// Reacción determinista a los errores típicos de gemma: <title> y páginas no pedidas, find copiado de otra página,
// etiqueta en línea perdida, style de medidas y reparación idéntica. Ollama simulado; Playwright real en los flujos.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "reaction-test-"));
const siteDir = path.join(tempRoot, "sitio");
const SPAN_H1 = "<h1>Bienvenidos a <span>Mi Empresa</span></h1>";

let scenario = {};
let prompts = {};

function readAll(dir, prefix = "") {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, readAll(path.join(dir, entry.name), relative));
    else files[relative] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  return files;
}

// Los mismos ajustes que los setup de los casos 11 (h1 con span) y 13 (regla main) de tests/benchGemma.js.
function resetSite() {
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  const index = path.join(siteDir, "index.html");
  fs.writeFileSync(index, fs.readFileSync(index, "utf8").replace("<h1>Bienvenidos a Mi Empresa</h1>", SPAN_H1));
  fs.appendFileSync(path.join(siteDir, "css", "styles.css"), "main { margin: 20px; }\n");
  prompts = { plan: [], review: [], repair: [], verify: [] };
  return readAll(siteDir);
}
const read = file => fs.readFileSync(path.join(siteDir, file), "utf8");

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const [system, user] = JSON.parse(body).messages.map(message => message.content);
    let payload;
    if (system.includes("Eres un agente de mantenimiento web")) {
      prompts.plan.push(user);
      payload = { explanation: "Plan simulado.", changes: scenario.plan, completedTasks: [], limitations: [] };
    } else if (system.includes("Eres un revisor independiente")) {
      prompts.review.push(user);
      payload = { approved: true, issues: [], review: "ok" };
    } else if (system.includes("Corrige una propuesta de cambios web")) {
      prompts.repair.push(user);
      payload = { explanation: "Reparación simulada.", changes: scenario.repair ?? scenario.plan, completedTasks: [], limitations: [] };
    } else if (system.includes("Eres un verificador independiente")) {
      prompts.verify.push(user);
      const approved = scenario.verify !== false;
      payload = { approved, issues: approved ? [] : ["Rechazo simulado."], review: "simulado", verifiedTasks: [], unverifiedTasks: [] };
    } else {
      res.writeHead(500);
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { content: JSON.stringify(payload) } }));
  });
});

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  process.env.AGENT_SITE_DIR = siteDir;
  process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
  process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
  process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.AGENT_PORT = "0";
  const { handleChange, validateChanges, editOnlyIssues, stripUnrequestedTitle, limitToNamedPages } = require("../agente/server");

  try {
    const files = resetSite();
    // Lo mismo que prepareChanges antes de propagar: edits efectivos, <title> no pedido y páginas no nombradas.
    const prepare = (instruction, changes, proposal = {}) =>
      limitToNamedPages(stripUnrequestedTitle(validateChanges({ changes }, files, instruction), files, instruction), files, instruction, proposal);
    const TAB_ERROR = /Se cambió el título de la pestaña \(<title>\) y no se pidió/;

    console.log("\n--- <title> no pedido ---");
    assert.throws(() => prepare("Cambia el título principal de la portada por \"Diseño web\"",
      [{ file: "index.html", edits: [{ find: "<title>Inicio | Mi Empresa</title>", replace: "<title>Diseño web</title>" }] }]), TAB_ERROR);

    let [contact] = prepare("Cambia el título de la página de contacto por Hablemos", [{ file: "contacto.html", edits: [
      { find: "<title>Contacto | Mi Empresa</title>", replace: "<title>Hablemos | Mi Empresa</title>" },
      { find: "<h1>Contacto</h1>", replace: "<h1>Hablemos</h1>" }
    ] }]);
    assert.equal(contact.content, files["contacto.html"].replace("<h1>Contacto</h1>", "<h1>Hablemos</h1>"));
    assert.deepEqual(contact.edits, [{ find: "<h1>Contacto</h1>", replace: "<h1>Hablemos</h1>" }]);

    const [brand] = prepare("Cambia Mi Empresa por Panadería Sol en todo el sitio",
      [{ file: "servicios.html", edits: [{ find: "<title>Servicios | Mi Empresa</title>", replace: "<title>Servicios | Panadería Sol</title>" }] }]);
    assert.match(brand.content, /<title>Servicios \| Panadería Sol<\/title>/);

    const [wish] = prepare("Deseo cambiar el h1 de la portada por Hola", [{ file: "index.html", edits: [
      { find: "<title>Inicio | Mi Empresa</title>", replace: "<title>Hola</title>" },
      { find: SPAN_H1, replace: "<h1>Hola</h1>" }
    ] }]);
    assert.match(wish.content, /<title>Inicio \| Mi Empresa<\/title>/);
    assert.equal(wish.edits.length, 1);
    console.log("✓ El <title> no pedido se restaura (y sin otro cambio va a la reparación); 'pestaña' o una marca de 2+ palabras en todo el sitio lo conservan.");

    console.log("\n--- Páginas no nombradas ---");
    const services = prepare("En la página de servicios cambia \"Diseño web y soporte.\" por \"Soporte\"", [
      { file: "servicios.html", edits: [{ find: "<h1>Nuestros servicios</h1>", replace: "<h1>Servicios</h1>" }] },
      { file: "contacto.html", edits: [{ find: "<h1>Contacto</h1>", replace: "<h1>Hablemos</h1>" }] }
    ]);
    assert.deepEqual(services.map(change => change.file), ["servicios.html"]);
    const home = prepare("En la portada cambia el h1 por Hola", ["index.html", "contacto.html", "servicios.html"].map(file =>
      ({ file, edits: [{ find: /<h1>[\s\S]*?<\/h1>/.exec(files[file])[0], replace: "<h1>Hola</h1>" }] })));
    assert.deepEqual(home.map(change => change.file), ["index.html"]);
    assert.throws(() => prepare("En la portada cambia el h1 por Hola",
      [{ file: "contacto.html", edits: [{ find: "<h1>Contacto</h1>", replace: "<h1>Hola</h1>" }] }]), /La solicitud solo nombra index\.html/);
    // "en contacto" nombra la página; lo descartado se avisa en limitations, una sola vez.
    const both = { limitations: ["No se cambió servicios.html: la solicitud no nombra esa página."] };
    const mixed = prepare("Cambia el título de la portada a Hola y en contacto pon el teléfono 555-0000", ["index.html", "contacto.html", "servicios.html"].map(file =>
      ({ file, edits: [{ find: /<h1>[\s\S]*?<\/h1>/.exec(files[file])[0], replace: "<h1>Hola</h1>" }] })), both);
    assert.deepEqual(mixed.map(change => change.file), ["index.html", "contacto.html"]);
    assert.deepEqual(both.limitations, ["No se cambió servicios.html: la solicitud no nombra esa página."]);
    const dropped = {};
    prepare("En la portada cambia el h1 por Hola", ["index.html", "contacto.html"].map(file =>
      ({ file, edits: [{ find: /<h1>[\s\S]*?<\/h1>/.exec(files[file])[0], replace: "<h1>Hola</h1>" }] })), dropped);
    assert.deepEqual(dropped.limitations, ["No se cambió contacto.html: la solicitud no nombra esa página."]);
    // Footer: propagateShared vuelve a copiar el cambio a index.html, así que no se avisa que no cambió.
    const footer = {};
    prepare("En contacto cambia el teléfono 555-1234 por 555-9876", ["contacto.html", "index.html"].map(file =>
      ({ file, edits: [{ find: "555-1234", replace: "555-9876" }] })), footer);
    assert.equal(footer.limitations, undefined);
    console.log("✓ Solo quedan las páginas nombradas.");

    console.log("\n--- Find copiado de otra página ---");
    const NAV_POST = '<a href="../blog/post.html">Blog</a>';
    const [nav] = validateChanges({ changes: [{ file: "contacto.html", edits: [{ find: NAV_POST, replace: '<a href="../blog/post.html">Noticias</a>' }] }] }, files);
    assert.deepEqual(nav.edits, [{ find: '<a href="blog/post.html">Blog</a>', replace: '<a href="blog/post.html">Noticias</a>' }]);
    assert.equal(nav.content, files["contacto.html"].replace('<a href="blog/post.html">Blog</a>', '<a href="blog/post.html">Noticias</a>'));
    assert.throws(() => validateChanges({ changes: [{ file: "contacto.html", edits: [{ find: NAV_POST, replace: '<a href="../blog/nuevo.html">Noticias</a>' }] }] }, files),
      /no aparece; lo más parecido/);
    // El mismo find literal en dos carpetas distintas apunta a sitios distintos: no se adivina.
    const LINK = '<a href="foto.html">Foto</a>';
    const folders = { "a/uno.html": `<p>${LINK}</p>`, "b/c/dos.html": `<p>${LINK}</p>`, "raiz.html": '<p><a href="a/foto.html">Foto</a> <a href="b/c/foto.html">Foto</a></p>' };
    assert.throws(() => validateChanges({ changes: [{ file: "raiz.html", edits: [{ find: LINK, replace: '<a href="foto.html">Imagen</a>' }] }] }, folders), /no aparece/);
    console.log("✓ El find de blog/post.html se reescribe para contacto.html solo si no hay duda.");

    console.log("\n--- Etiquetas en línea ---");
    const [span] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: SPAN_H1, replace: "<h1>Bienvenidos a Panadería Sol</h1>" }] }] }, files, "Cambia el título principal de la portada por \"Bienvenidos a Panadería Sol\"");
    assert.deepEqual(span.edits, [{ find: SPAN_H1, replace: "<h1>Bienvenidos a <span>Panadería Sol</span></h1>" }]);
    assert.deepEqual(editOnlyIssues(files, [span]), []);
    const outer = validateChanges({ changes: [{ file: "index.html", edits: [{ find: SPAN_H1, replace: "<h1>Hola Panadería Sol</h1>" }] }] }, files, "Cambia el título");
    const outerIssues = editOnlyIssues(files, outer);
    assert.equal(outerIssues.length, 1);
    assert.match(outerIssues[0], /quitó <span> <\/span>; conserva exactamente estas etiquetas, en este orden: <h1> <span> <\/span> <\/h1>/);
    const [plain] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: SPAN_H1, replace: "<h1>Bienvenidos a Mi Empresa</h1>" }] }] }, files, "Quita el span del título de la portada");
    assert.doesNotMatch(plain.content, /<span>/);
    const phone = { "index.html": "<p>Llama al <strong>555-1234</strong></p>" };
    const [strong] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: phone["index.html"], replace: "<p>Llama al 555-9876</p>" }] }] }, phone, "Cambia el teléfono");
    assert.equal(strong.content, "<p>Llama al <strong>555-9876</strong></p>");
    console.log("✓ Se conserva una etiqueta en línea si solo cambió su texto, salvo que se pida quitarla.");

    console.log("\n--- style de medidas ---");
    const styled = validateChanges({ changes: [{ file: "index.html", edits: [{ find: "<main>", replace: '<main style="margin: 40px;">' }] }] }, files);
    const styleIssues = editOnlyIssues(files, styled);
    assert.ok(styleIssues.some(issue => issue.includes(JSON.stringify({ file: "css/styles.css", find: "main { margin: 20px; }", replace: "main { margin: 40px; }" }))), styleIssues.join("\n"));
    console.log("✓ El issue trae el edit de CSS ya armado.");

    console.log("\n--- Casos límite de la revisión ---");
    // Un edit dentro del <title> (sin la etiqueta completa) se descarta y el revisor no lo ve.
    const [partial] = prepare("cambia el h1 de la portada a Hola", [{ file: "index.html", edits: [
      { find: "Inicio | Mi Empresa</title>", replace: "Hola | Mi Empresa</title>" }, { find: SPAN_H1, replace: "<h1>Hola</h1>" }] }]);
    assert.deepEqual(partial.edits, [{ find: SPAN_H1, replace: "<h1>Hola</h1>" }]);
    assert.match(partial.content, /<title>Inicio \| Mi Empresa<\/title>/);
    // La excepción de marca solo acepta ese reemplazo exacto (sin importar mayúsculas), no cualquier <title>.
    assert.throws(() => prepare("Cambia Mi Empresa por Panadería Sol en todo el sitio",
      [{ file: "servicios.html", edits: [{ find: "<title>Servicios | Mi Empresa</title>", replace: "<title>Ofertas</title>" }] }]), TAB_ERROR);
    assert.equal(prepare("cambia mi empresa por Panadería Sol en todo el sitio",
      [{ file: "servicios.html", edits: [{ find: "<title>Servicios | Mi Empresa</title>", replace: "<title>Servicios | Panadería Sol</title>" }] }]).length, 1);
    // El <title> de un <svg> no es la pestaña.
    const svg = { "index.html": "<html><head><title>Inicio</title></head><body><svg><title>Teléfono</title></svg></body></html>" };
    const [icon] = stripUnrequestedTitle(validateChanges({ changes: [{ file: "index.html", edits: [{ find: "<title>Teléfono</title>", replace: "<title>Llámanos</title>" }] }] }, svg), svg, "Cambia el texto del ícono a Llámanos");
    assert.match(icon.content, /<title>Llámanos<\/title><\/svg>/);
    // "el botón de la página de contacto" es el menú: no limita páginas. Un limitations de texto no se pierde.
    assert.equal(prepare("En el menú, el botón de la página de contacto debe decir Escríbenos",
      [{ file: "index.html", edits: [{ find: '<a href="contacto.html">Contacto</a>', replace: '<a href="contacto.html">Escríbenos</a>' }] }]).length, 1);
    const plan = { limitations: "nota del modelo" };
    prepare("En la portada cambia el margen del main a 40px", [{ file: "css/styles.css", edits: [{ find: "main { margin: 20px; }", replace: "main { margin: 40px; }" }] }], plan);
    assert.equal(plan.limitations[0], "nota del modelo");
    // keepInlineTags no actúa ante la duda: quitar el subrayado, palabras agregadas al lado, texto vacío o un ">" en un atributo.
    const inline = (h1, replace, instruction = "Cambia el título") => {
      const page = { "index.html": `<h1>${h1}</h1>` };
      return validateChanges({ changes: [{ file: "index.html", edits: [{ find: `<h1>${h1}</h1>`, replace }] }] }, page, instruction)[0].content;
    };
    assert.equal(inline("Hola <u>mundo</u>", "<h1>Hola mundo</h1>", "Quita el subrayado de mundo"), "<h1>Hola mundo</h1>");
    assert.equal(inline("Somos <b>Mi Empresa</b>, líderes", "<h1>Somos el equipo de Mi Empresa, líderes</h1>"), "<h1>Somos el equipo de Mi Empresa, líderes</h1>");
    assert.equal(inline("Hola <b>mundo</b>", "<h1>Hola </h1>"), "<h1>Hola </h1>");
    assert.equal(inline('Hola <span title="a>b">mundo</span>', "<h1>Hola Sol</h1>"), "<h1>Hola Sol</h1>");
    // La pista de CSS no sugiere una regla dentro de @media, la de una etiqueta repetida ni un valor que se rechaza.
    const hint = (css, page, find, replace) => editOnlyIssues({ "index.html": page, "css/s.css": css },
      validateChanges({ changes: [{ file: "index.html", edits: [{ find, replace }] }] }, { "index.html": page })).join(" ");
    assert.doesNotMatch(hint("@media (max-width:600px){ h1 { margin: 0; } }", "<h1>A</h1>", "<h1>", '<h1 style="margin: 20px">'), /css\/s\.css/);
    assert.doesNotMatch(hint("p { font-size: 1rem; }", "<p>A</p><p>B</p>", "<p>A", '<p style="font-size: 20px">A'), /css\/s\.css/);
    assert.doesNotMatch(hint("h1 { font-size: 2rem; }", "<h1>A</h1>", "<h1>", '<h1 style="font-size: 0">'), /css\/s\.css/);
    console.log("✓ Los casos límite se rechazan o se dejan a editOnlyIssues en vez de adivinar.");

    console.log("\n--- Flujo: menú + <title> (caso 6) ---");
    resetSite();
    scenario = { plan: [{ file: "blog/post.html", edits: [
      { find: "<title>Blog | Mi Empresa</title>", replace: "<title>Noticias | Mi Empresa</title>" },
      { find: '<a href="../blog/post.html">Blog</a>', replace: '<a href="../blog/post.html">Noticias</a>' }
    ] }] };
    let result = await handleChange("Cambia el texto del menú Blog por Noticias en todas las páginas");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.match(read("blog/post.html"), /<title>Blog \| Mi Empresa<\/title>/);
    for (const page of ["index.html", "contacto.html", "servicios.html", "blog/post.html"]) assert.match(read(page), />Noticias<\/a>/, page);
    const seen = prompts.review.map(user => user.split("DESPUÉS PROPUESTO")[1]);
    assert.ok(seen.length && seen.every(after => after.includes("Noticias") && !after.includes("<title>")), seen.join("\n"));
    console.log("✓ Se aplica el menú sin el <title> y el revisor no ve el <title>.");

    console.log("\n--- Flujo: .css compartido desde la portada ---");
    resetSite();
    scenario = { plan: [{ file: "css/styles.css", edits: [{ find: "main { margin: 20px; }", replace: "main { margin: 40px; }" }] }] };
    result = await handleChange("En la portada cambia el margen del main a 40px");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.ok(result.limitations.includes("El cambio en css/styles.css también afecta a: blog/post.html, contacto.html, servicios.html."), JSON.stringify(result.limitations));
    console.log("✓ Se aplica y las limitations nombran las otras 3 páginas.");

    console.log("\n--- Flujo: reparación idéntica ---");
    resetSite();
    scenario = { plan: [{ file: "contacto.html", edits: [{ find: "<p>Horario: 9 a 18</p>", replace: "<p>Horario: 10 a 19</p>" }] }], verify: false };
    result = await handleChange("En la página de contacto cambia el horario a 10 a 19");
    assert.equal(result.applied, false);
    assert.deepEqual([prompts.review.length, prompts.verify.length, prompts.repair.length], [1, 1, 2]);
    assert.equal(read("contacto.html"), fs.readFileSync(path.join(FIXTURE, "contacto.html"), "utf8"));
    console.log("✓ Una reparación idéntica no se vuelve a revisar, aplicar ni verificar.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
