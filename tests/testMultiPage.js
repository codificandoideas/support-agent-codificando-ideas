// Sitio de varias páginas (index, servicios, contacto, blog/post con ../css): Ollama simulado y Playwright real.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-page-test-"));
const siteDir = path.join(tempRoot, "sitio");
const PAGES = ["blog/post.html", "contacto.html", "index.html", "servicios.html"];

// Qué responde el modelo simulado en cada escenario, y los prompts que recibió.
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

const read = file => fs.readFileSync(path.join(siteDir, file), "utf8");
const original = readAll(FIXTURE);

function resetSite() {
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  prompts = { plan: [], review: [], repair: [], verify: [], current: [] };
}

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const { messages } = JSON.parse(body);
    const [system, user] = messages.map(message => message.content);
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
    } else if (system.includes("verificador de solicitudes de mantenimiento")) {
      prompts.current.push(user);
      payload = { approved: true, issues: [], review: "Ya cumple.", verifiedTasks: [], unverifiedTasks: [] };
    } else {
      res.writeHead(500);
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { content: JSON.stringify(payload) } }));
  });
});

const edit = (file, from, to) => {
  assert.ok(original[file].includes(from), `${file} no contiene ${from}`);
  return { file, content: original[file].split(from).join(to) };
};

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  process.env.AGENT_SITE_DIR = siteDir;
  process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
  process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
  process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.AGENT_PORT = "0";
  const { handleChange, selectContext } = require("../agente/server");

  try {
    console.log("\n--- Cambio en una subpágina ---");
    resetSite();
    scenario = { plan: [edit("servicios.html", "Nuestros servicios", "Servicios 2026")] };
    let result = await handleChange("En servicios.html cambia el título Nuestros servicios por Servicios 2026");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual(result.modifiedFiles, ["servicios.html"]);
    assert.match(read("servicios.html"), /<h1>Servicios 2026<\/h1>/);
    assert.equal(read("index.html"), original["index.html"]);
    assert.match(prompts.plan[0], /PÁGINAS DEL SITIO[\s\S]*servicios\.html: pestaña «Servicios \| Mi Empresa», h1 «Nuestros servicios»/);
    assert.match(prompts.verify[0], /PÁGINAS MODIFICADAS: servicios\.html\n/);
    assert.match(prompts.verify[0], /INSPECCIÓN DESPUÉS:[\s\S]*Servicios 2026/, "el verificador debe ver la página cambiada");
    assert.match(prompts.verify[0], /OTRAS PÁGINAS:[\s\S]*"file":"index\.html","sinCambios":true/);
    console.log("✓ El cambio en servicios.html se inspecciona, se verifica y se conserva.");

    console.log("\n--- Cambio en una página de subcarpeta ---");
    resetSite();
    scenario = { plan: [edit("blog/post.html", "Primer artículo", "Artículo actualizado")] };
    result = await handleChange("En el blog cambia el título del artículo por Artículo actualizado");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual(result.modifiedFiles, ["blog/post.html"]);
    assert.match(prompts.verify[0], /PÁGINAS MODIFICADAS: blog\/post\.html\n/);
    assert.doesNotMatch(prompts.verify[0], /no existe|ERR_FILE_NOT_FOUND|"status":404|Failed to load resource/, "../css y los enlaces ../ del blog deben resolver");
    console.log("✓ blog/post.html (rutas ../) se inspecciona sin falsos errores.");

    console.log("\n--- Cambio en todas las páginas (footer repetido) ---");
    resetSite();
    const phone = [edit("index.html", "5551234\">555-1234", "5559999\">555-9999")];
    scenario = { plan: phone };
    result = await handleChange("Cambia el teléfono 555-1234 por 555-9999 en todas las páginas");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual([...result.modifiedFiles].sort(), PAGES);
    for (const file of PAGES) {
      assert.match(read(file), /<a href="tel:5559999">555-9999<\/a>/, `${file} debe tener el teléfono nuevo`);
      assert.doesNotMatch(read(file), /555-?1234/);
    }
    assert.match(read("blog/post.html"), /href="\.\.\/contacto\.html"/, "el resto de la página no se toca");
    assert.doesNotMatch(prompts.review[0], /Nuestros servicios/, "al revisor no le llegan las páginas copiadas completas");
    assert.match(prompts.review[0], /se copia también a: .*servicios\.html/);
    console.log("✓ El modelo edita una página y el footer se copia a las 4.");

    console.log("\n--- Rechazo: se restauran todas las páginas ---");
    resetSite();
    scenario = { plan: phone, verify: false };
    result = await handleChange("Cambia el teléfono 555-1234 por 555-9999 en todas las páginas");
    assert.equal(result.applied, false);
    assert.equal(result.modifiedFiles.length, 4);
    assert.deepEqual(readAll(siteDir), original, "todas las páginas deben volver al original byte a byte");
    console.log("✓ Un cambio de 4 páginas rechazado restaura las 4.");

    console.log("\n--- Menú y teléfono editados en una página: se copian solo dentro de header/footer ---");
    resetSite();
    const half = original["index.html"]
      .replace(">Servicios</a>", ">Soluciones</a>")
      .replace(">Inicio</a>", ">Home</a>")
      .replace("555-1234", "555-0000");
    scenario = { plan: [{ file: "index.html", content: half }] };
    result = await handleChange("Cambia Servicios del menú por Soluciones, Inicio por Home y el teléfono por 555-0000");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual([...result.modifiedFiles].sort(), PAGES);
    for (const file of PAGES) {
      assert.match(read(file), />Soluciones<\/a>[\s\S]*>555-0000</, `${file} debe tener menú y teléfono nuevos`);
      assert.match(read(file), />Home<\/a>/, `${file}: el <title> de index que dice Inicio no impide copiar`);
    }
    assert.match(read("servicios.html"), /<title>Servicios \| Mi Empresa<\/title>/, "el <title> no es parte del menú");
    assert.match(read("index.html"), /<title>Inicio \| Mi Empresa<\/title>/);
    console.log("✓ El cambio se copia a las 4 páginas sin tocar <title> ni <h1>.");

    console.log("\n--- Menú pedido en una sola página: se avisa que cambió en más ---");
    for (const [request, avisa] of [["En la portada cambia el enlace del menú Contacto por Escríbenos", true], ["En el menú cambia el enlace Contacto por Escríbenos", false]]) {
      resetSite();
      scenario = { plan: [edit("index.html", ">Contacto</a>", ">Escríbenos</a>")] };
      result = await handleChange(request);
      assert.equal(result.applied, true, JSON.stringify(result.verification));
      assert.deepEqual([...result.modifiedFiles].sort(), PAGES);
      assert.equal(/también se ve en otras páginas/.test(result.explanation), avisa, `${request}: ${result.explanation}`);
    }
    console.log("✓ La explicación dice que también se ve en otras páginas.");

    console.log("\n--- El modelo edita él mismo el menú o el pie de varias páginas ---");
    const nombre = file => edit(file, ">Contacto</a>", ">Hablemos</a>");
    const numero = file => edit(file, "555-1234<", "555-0000<");
    for (const [request, plan, changed, avisa] of [
      ["En la página de servicios cambia el texto \"Contacto\" del menú por \"Hablemos\"", ["servicios.html", "index.html", "blog/post.html"].map(nombre), PAGES, true],
      ["En la portada cambia el texto \"Contacto\" del menú por \"Hablemos\"", PAGES.map(nombre), PAGES, true],
      ["En la página de servicios cambia el texto \"Contacto\" del menú por \"Hablemos\"", [nombre("servicios.html")], ["servicios.html"], false],
      ["En contacto.html y en servicios.html pon el teléfono 555-0000 en el pie", ["contacto.html", "servicios.html"].map(numero), ["contacto.html", "servicios.html"], false],
      ["En contacto.html y servicios.html cambia el teléfono del pie a 555-0000", ["contacto.html", "servicios.html"].map(numero), ["contacto.html", "servicios.html"], false],
      ["En la página de contacto y la de servicios cambia el teléfono del pie a 555-0000", ["contacto.html", "servicios.html"].map(numero), ["contacto.html", "servicios.html"], false],
      ["En la página de contacto y de servicios cambia el enlace \"Contacto\" del menú por \"Hablemos\"", ["contacto.html", "servicios.html"].map(nombre), ["contacto.html", "servicios.html"], false],
      ["En la página de contacto y la de servicios cambia el enlace \"Contacto\" del menú por \"Hablemos\"", ["contacto.html", "index.html"].map(nombre), PAGES, true],
      ["Solo en la página de contacto pon el teléfono 555-0000 en el pie", ["contacto.html", "servicios.html"].map(numero), ["contacto.html", "servicios.html"], true]
    ]) {
      resetSite();
      scenario = { plan };
      result = await handleChange(request);
      assert.equal(result.applied, true, JSON.stringify(result));
      assert.deepEqual([...result.modifiedFiles].sort(), changed, request);
      assert.equal(/también se ve en otras páginas/.test(result.explanation), avisa, `${request}: ${result.explanation}`);
    }
    console.log("✓ Si tocó páginas no pedidas, el menú queda igual en todas y se avisa; las pedidas no se copian a más.");

    console.log("\n--- El mismo texto en el menú y en el pie: solo se copia donde se cambió ---");
    const same = Object.fromEntries(PAGES.map(file => [file, original[file].replace("<footer>", "<footer><h4>Contacto</h4>")]));
    for (const [request, where] of [["En el menú cambia el enlace Contacto por Escríbenos", ">Contacto</a>"], ["En el pie cambia el título Contacto por Escríbenos", ">Contacto</h4>"]]) {
      resetSite();
      for (const file of PAGES) fs.writeFileSync(path.join(siteDir, file), same[file]);
      const to = where.replace("Contacto", "Escríbenos");
      scenario = { plan: [{ file: "index.html", content: same["index.html"].replace(where, to) }] };
      result = await handleChange(request);
      assert.equal(result.applied, true, JSON.stringify(result.verification));
      for (const file of PAGES) assert.equal(read(file), same[file].replace(where, to), `${request}: ${file}`);
    }
    console.log("✓ Cambiar el menú no toca el pie, ni al revés.");

    console.log("\n--- El mismo <a> en el menú y en el pie: se cambia el de la zona que nombra el pedido ---");
    const link = file => `<a href="${file.includes("/") ? "../" : ""}contacto.html">Contacto</a>`;
    const twins = Object.fromEntries(PAGES.map(file => [file, original[file].replace("<footer>", `<footer>${link(file)}`)]));
    for (const [request, zone] of [
      ["En el menú cambia el enlace Contacto por Escríbenos", "nav"],
      ["En la barra de menú cambia el enlace Contacto por Escríbenos", "nav"],
      ["Menú: cambia el enlace Contacto por Escríbenos", "nav"],
      ["En el pie de página cambia el enlace Contacto por Escríbenos", "footer"],
      ["Cambia el enlace Contacto por Escríbenos en el menú y en el pie", null],
      ["Cambia el enlace Contacto por Escríbenos", null]
    ]) {
      resetSite();
      for (const file of PAGES) fs.writeFileSync(path.join(siteDir, file), twins[file]);
      scenario = { plan: [{ file: "index.html", edits: [{ find: link("index.html"), replace: link("index.html").replace("Contacto", "Escríbenos") }] }] };
      result = await handleChange(request);
      assert.equal(result.applied, Boolean(zone), `${request}: ${JSON.stringify(result.message)}`);
      for (const file of PAGES) {
        const expected = zone ? twins[file].replace(new RegExp(`<${zone}>[^]*</${zone}>`), part => part.replace(">Contacto<", ">Escríbenos<")) : twins[file];
        assert.equal(read(file), expected, `${request}: ${file}`);
      }
    }
    console.log("✓ Solo cambia esa zona en las 4 páginas; si nombra las dos o ninguna, se rechaza como antes.");

    // Un restaurante con página "Menú": el título no es el enlace del menú.
    const carta = original["servicios.html"].replace("</nav>", "<a href=\"menu.html\">Menú</a></nav>").replace("Nuestros servicios", "Menú");
    for (const [request, applied] of [
      ["En la página del menú cambia el título Menú por Carta", false],
      ["En menu.html cambia el título principal \"Menú\" por \"Carta\"", false],
      ["En el pie y menú cambia Menú por Carta", false],
      ["En la página del menú cambia el enlace Menú del menú por Carta", true]
    ]) {
      resetSite();
      fs.writeFileSync(path.join(siteDir, "menu.html"), carta);
      scenario = { plan: [{ file: "menu.html", edits: [{ find: ">Menú</", replace: ">Carta</" }] }] };
      result = await handleChange(request);
      assert.equal(result.applied, applied, `${request}: ${JSON.stringify(result.message)}`);
      assert.equal(read("menu.html"), applied ? carta.replace(">Menú</a>", ">Carta</a>") : carta, request);
    }
    console.log("✓ \"La página del menú\" y \"el título Menú\" no se toman por el menú de navegación.");

    console.log("\n--- Teléfono arriba en una página y en el pie de las otras: cambia en todas ---");
    const tel = "<a href=\"tel:5551234\">555-1234</a>", telNuevo = "<a href=\"tel:5559999\">555-9999</a>";
    const arriba = { ...original, "index.html": original["index.html"].replace(tel, "").replace("<header>", `<header>${tel}`) };
    // Si index lo tiene en las dos zonas y solo se pide el pie, las otras tampoco cambian arriba.
    const enLosDos = Object.fromEntries(PAGES.map(file => [file, original[file].replace("<header>", `<header>${tel}`)]));
    for (const [request, pages, from, to] of [
      ["Cambia el teléfono 555-1234 por 555-9999", arriba, tel, telNuevo],
      ["Cambia el teléfono a 555-9999 en todas las páginas", arriba, tel, telNuevo],
      ["Cambia el teléfono 555-1234 por 555-9999 en el encabezado y en el pie", arriba, tel, telNuevo],
      ["En el pie cambia el teléfono 555-1234 por 555-9999", enLosDos, `Tel: ${tel}`, `Tel: ${telNuevo}`]
    ]) {
      resetSite();
      for (const file of PAGES) fs.writeFileSync(path.join(siteDir, file), pages[file]);
      scenario = { plan: [{ file: "index.html", content: pages["index.html"].replace(from, to) }] };
      result = await handleChange(request);
      assert.equal(result.applied, true, JSON.stringify(result.verification));
      for (const file of PAGES) assert.equal(read(file), pages[file].replace(from, to), `${request}: ${file}`);
    }
    console.log("✓ El teléfono no queda a medias.");
    // Si se pide el pie, o el dato es un año, el encabezado de contacto.html no cambia.
    for (const [request, was, now] of [
      ["En el pie cambia el teléfono 555-1234 por 555-9999", tel, telNuevo],
      ["En el pie actualiza el año a 2025", "<b>2024</b>", "<b>2025</b>"],
      ["Actualiza el año a 2025", "<b>2024</b>", "<b>2025</b>"]
    ]) {
      const pages = Object.fromEntries(PAGES.map(file => [file, original[file].replace(tel, "").replace("<footer>", `<footer><p>${was}</p>`)]));
      pages["contacto.html"] = pages["contacto.html"].replace("<header>", `<header><p>${was}</p>`);
      resetSite();
      for (const file of PAGES) fs.writeFileSync(path.join(siteDir, file), pages[file]);
      const change = html => html.replace(`<footer><p>${was}</p>`, `<footer><p>${now}</p>`);
      scenario = { plan: [{ file: "index.html", content: change(pages["index.html"]) }] };
      result = await handleChange(request);
      assert.equal(result.applied, true, JSON.stringify(result.verification));
      for (const file of PAGES) assert.equal(read(file), change(pages[file]), `${request}: ${file}`);
    }
    console.log("✓ Un cambio del pie no toca el encabezado de otra página.");

    console.log("\n--- Cambio que la inspección no mide (outline-color): el verificador ve esa página ---");
    const aviso = original["contacto.html"].replace("</head>", "<style>.aviso { outline-color: #ffcc00; }</style></head>").replace("<p>Horario", "<p class=\"aviso\">Horario");
    const cssAviso = `${original["css/styles.css"]}\n.aviso { outline-color: #ffcc00; }\n`;
    for (const [file, plan] of [
      ["contacto.html", { edits: [{ find: ".aviso { outline-color: #ffcc00; }", replace: ".aviso { outline-color: #00aa55; }" }] }],
      ["contacto.html", { content: aviso.replace("#ffcc00", "#00aa55") }],
      ["css/styles.css", { edits: [{ find: ".aviso { outline-color: #ffcc00; }", replace: ".aviso { outline-color: #00aa55; }" }] }]
    ]) {
      resetSite();
      fs.writeFileSync(path.join(siteDir, "contacto.html"), aviso);
      if (file.endsWith(".css")) {
        fs.writeFileSync(path.join(siteDir, "contacto.html"), aviso.replace(/<style>.*<\/style>/, ""));
        fs.writeFileSync(path.join(siteDir, file), cssAviso);
      }
      scenario = { plan: [{ file, ...plan }] };
      result = await handleChange("En contacto.html cambia el outline-color de .aviso de #ffcc00 a #00aa55");
      assert.equal(result.applied, true, JSON.stringify(result));
      assert.match(prompts.verify[0], /INSPECCIÓN DESPUÉS:\n\{"contacto\.html":/, "la página cambiada, no index.html");
      assert.match(prompts.verify[0], new RegExp(`"file":"${file}","antes":\\[[^\\]]*#ffcc00[^\\]]*\\],"despues":\\[[^\\]]*#00aa55`));
    }
    assert.doesNotMatch(prompts.verify[0], /PÁGINAS MODIFICADAS: contacto/, "si esto falla, la inspección ya mide el outline-color");
    console.log("✓ El verificador recibe contacto.html y el código que cambió.");

    console.log("\n--- Fondo de un <p> cambiado en el CSS: la inspección lo mide ---");
    resetSite();
    fs.writeFileSync(path.join(siteDir, "contacto.html"), original["contacto.html"].replace("<p>Horario", "<p class=\"aviso\">Horario"));
    fs.writeFileSync(path.join(siteDir, "css/styles.css"), `${original["css/styles.css"]}\n.aviso { background: #ffcc00; }\n`);
    scenario = { plan: [{ file: "css/styles.css", edits: [{ find: ".aviso { background: #ffcc00; }", replace: ".aviso { background: #00aa55; }" }] }] };
    result = await handleChange("En contacto.html cambia el color de fondo de .aviso de #ffcc00 a #00aa55");
    assert.equal(result.applied, true, JSON.stringify(result));
    const fondo = color => `"backgrounds":\\[\\{"className":"aviso","text":"Horario: 9 a 18","background":"${color}"`;
    assert.match(prompts.verify[0], new RegExp(`INSPECCIÓN ANTES:[^]*${fondo("#ffcc00")}[^]*INSPECCIÓN DESPUÉS:[^]*${fondo("#00aa55")}`));
    assert.match(prompts.verify[0], /PÁGINAS MODIFICADAS: contacto\.html\n/);
    console.log("✓ El verificador ve el fondo viejo y el nuevo del <p>.");

    console.log("\n--- Pedido sobre una sola página: no se copia ---");
    resetSite();
    scenario = { plan: [edit("contacto.html", "555-1234<", "555-0000<")] };
    result = await handleChange("Solo en la página de contacto pon el teléfono 555-0000 en el footer");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual(result.modifiedFiles, ["contacto.html"]);
    assert.equal(read("index.html"), original["index.html"]);
    console.log("✓ Solo cambia contacto.html.");

    console.log("\n--- Enlace relativo del menú: se reescribe para la subcarpeta ---");
    resetSite();
    scenario = { plan: [edit("index.html", "href=\"contacto.html\"", "href=\"contacto.html#form\"")] };
    result = await handleChange("El enlace Contacto del menú debe ir al formulario (#form)");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual([...result.modifiedFiles].sort(), PAGES);
    assert.match(read("blog/post.html"), /href="\.\.\/contacto\.html#form"/);
    console.log("✓ blog/post.html recibe ../contacto.html#form.");

    console.log("\n--- Menú que no se puede copiar a una página: coherencia por URL, no solo por texto ---");
    resetSite();
    // El blog enlaza "../blog/post.html", no "post.html": el fragmento no se encuentra y el texto del menú no cambia.
    scenario = { plan: [edit("index.html", "href=\"blog/post.html\"", "href=\"blog/post.html#top\"")] };
    result = await handleChange("El enlace Blog del menú debe ir a #top");
    assert.equal(result.applied, false);
    assert.ok(
      result.verification.issues.some(issue => /El <nav> cambió en .*index\.html.* pero sigue igual en blog\/post\.html/.test(issue)),
      JSON.stringify(result.verification.issues)
    );
    assert.deepEqual(readAll(siteDir), original);
    console.log("✓ Un nav distinto entre páginas (solo en el href) se rechaza y se restaura.");

    console.log("\n--- Enlaces externos sin esquema, rutas limpias y enlaces viejos ---");
    resetSite();
    fs.writeFileSync(path.join(siteDir, "index.html"), original["index.html"].replace("</footer>",
      "<a href=\"//www.facebook.com/miempresa\">FB</a><a href=\"/contacto\">c</a><a href=\"%E0%A4%A\">x</a><a href=\"viejo.html\">v</a></footer>"));
    scenario = { plan: [] };
    result = await handleChange("El título de la pestaña de inicio debe ser Inicio | Mi Empresa");
    assert.equal(result.status, "already_satisfied", JSON.stringify(result.verification));
    console.log("✓ La inspección no se cae y un enlace roto viejo no bloquea 'ya está cumplido'.");

    console.log("\n--- Enlace a una página que no existe ---");
    resetSite();
    scenario = { plan: [edit("index.html", "href=\"contacto.html\"", "href=\"contactos.html\"")] };
    result = await handleChange("En el menú, el enlace de Contacto debe ir a contactos");
    assert.equal(result.applied, false);
    assert.ok(
      result.verification.issues.some(issue => /Enlace roto en index\.html: .*contactos\.html/.test(issue)),
      JSON.stringify(result.verification.issues)
    );
    assert.deepEqual(readAll(siteDir), original);
    console.log("✓ Un enlace roto entre páginas se detecta en el navegador y se restaura.");

    console.log("\n--- Cambio en servicios.html que rompe el enlace a contacto.html ---");
    resetSite();
    scenario = { plan: [edit("servicios.html", "href=\"contacto.html\"", "href=\"contacto-nuevo.html\"")] };
    result = await handleChange("En servicios.html el enlace de Contacto debe ir a contacto-nuevo.html");
    assert.equal(result.applied, false);
    assert.ok(result.verification.issues.some(issue => /Enlace roto en servicios\.html: .*contacto-nuevo\.html/.test(issue)),
      JSON.stringify(result.verification.issues));
    assert.deepEqual(readAll(siteDir), original);
    console.log("✓ El enlace roto nuevo se rechaza y se restaura.");

    console.log("\n--- Enlaces rotos a una carpeta y al dominio propio ---");
    // canonical con www: el enlace sin www es del mismo sitio. og:url de la portada: la raíz es "/".
    const canonical = "<link rel=\"canonical\" href=\"https://www.miempresa.com/servicios.html\">";
    for (const [label, href, broken, head] of [
      ["carpeta sin index.html", "blog/", "blog/", canonical],
      ["dominio propio", "https://miempresa.com/contactos.html", "miempresa.com/contactos.html", canonical],
      ["dominio propio (og:url)", "https://miempresa.com/contactos.html", "miempresa.com/contactos.html", "<meta property=\"og:url\" content=\"https://miempresa.com/servicios\">"],
      [".htm", "contacto-nuevo.htm", "contacto-nuevo.htm", ""]
    ]) {
      resetSite();
      const withCanonical = original["servicios.html"].replace("</head>", `${head}</head>`);
      fs.writeFileSync(path.join(siteDir, "servicios.html"), withCanonical);
      scenario = { plan: [{ file: "servicios.html", content: withCanonical.replace("href=\"contacto.html\"", `href="${href}"`) }] };
      result = await handleChange(`En servicios.html el enlace de Contacto debe ir a ${href}`);
      assert.equal(result.applied, false, label);
      assert.ok(result.verification.issues.some(issue => issue.startsWith("Enlace roto en servicios.html") && issue.includes(broken)),
        `${label}: ${JSON.stringify(result.verification.issues)}`);
      console.log(`✓ Enlace roto a ${label}: se rechaza.`);
    }

    console.log("\n--- Cambio de texto con enlaces que ya estaban rotos ---");
    resetSite();
    // Enlaces viejos rotos (página, carpeta y dominio propio): siguen ahí y no bloquean.
    const oldBroken = original["servicios.html"]
      // Publicado en una subcarpeta (/es/): los enlaces absolutos se buscan desde ahí.
      .replace("</head>", "<link rel=\"canonical\" href=\"https://miempresa.com/es/servicios.html\"></head>")
      .replace("<p>Diseño web y soporte.</p>", "<p>Diseño web y soporte. <a href=\"viejo.html\">v</a> <a href=\"vieja/\">c</a> " +
        "<a href=\"https://miempresa.com/es/antes.html\">a</a> <a href=\"x.html\">b</a> <a href=\"y.html\">i</a></p>");
    fs.writeFileSync(path.join(siteDir, "servicios.html"), oldBroken);
    fs.writeFileSync(path.join(siteDir, "blog/index.html"), original["blog/post.html"]);
    // Enlaces nuevos que sí existen: una carpeta con index.html, la raíz "/" y una página del dominio propio.
    scenario = { plan: [{ file: "servicios.html", content: oldBroken.replace("Nuestros servicios", "Servicios 2026")
      .replace("href=\"x.html\"", "href=\"blog/\"").replace("href=\"y.html\"", "href=\"/\"")
      .replace("href=\"vieja/\"", "href=\"https://www.miempresa.com/es/contacto.html\"")
      .replace("href=\"viejo.html\"", "href=\"https://miempresa.com/otra-app/\"") }] };
    result = await handleChange("En servicios.html cambia el título Nuestros servicios por Servicios 2026");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.match(read("servicios.html"), /<h1>Servicios 2026<\/h1>/);
    console.log("✓ Los enlaces rotos viejos no bloquean; carpeta con index.html, '/' y el dominio propio existente no son rotos.");

    console.log("\n--- Ya cumplido, con un error viejo en otra página ---");
    resetSite();
    fs.writeFileSync(path.join(siteDir, "blog/post.html"),
      original["blog/post.html"].replace("</main>", "<img src=\"../img/no-existe.png\" alt=\"\"></main>"));
    scenario = { plan: [] };
    result = await handleChange("El título de servicios.html debe ser Nuestros servicios");
    assert.equal(result.status, "already_satisfied", JSON.stringify(result.verification));
    assert.match(prompts.current[0], /"servicios\.html":\{"snapshot"/, "la página nombrada va completa");
    console.log("✓ Un fallo de blog/post.html no bloquea un pedido sobre servicios.html.");

    console.log("\n--- Plan sin cambios (find == replace) con el texto pedido ausente ---");
    const OLD_TITLE = "<title>Servicios | Mi Empresa</title>";
    const NEW_TITLE = "<title>Servicios | Mi Empresa Monterrey</title>";
    const sameEdit = title => [{ file: "servicios.html", edits: [{ find: title, replace: title }] }];
    const quotedRequest = 'Cambia el título de la pestaña de la página de servicios a "Servicios | Mi Empresa Monterrey"';
    resetSite();
    scenario = { plan: sameEdit(OLD_TITLE), repair: [{ file: "servicios.html", edits: [{ find: OLD_TITLE, replace: NEW_TITLE }] }] };
    result = await handleChange(quotedRequest);
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.ok(read("servicios.html").includes(NEW_TITLE));
    assert.equal(prompts.current.length, 0, "no se pregunta si ya está cumplido");
    assert.match(prompts.repair[0], /el texto pedido \\?"Servicios \| Mi Empresa Monterrey\\?" no está en el sitio/);
    console.log("✓ El texto entre comillas que no está en el sitio va a reparación, no a 'ya cumplido'.");

    // Ya puesto (también con entidades, espacios distintos o partido por etiquetas): ya cumplido, igual que antes.
    for (const [title, request] of [[NEW_TITLE, quotedRequest], ["<title>Servicios &#124; Mi Empresa\n      Monterrey</title>", quotedRequest],
      ["<title>Dise&ntilde;o &amp; Web</title>", "Cambia el título de servicios a “Diseño & Web”"],
      ["<title>Servicios</title><b>Hola <strong>mundo</strong></b>", "Que servicios diga «Hola mundo»"]]) {
      resetSite();
      fs.writeFileSync(path.join(siteDir, "servicios.html"), original["servicios.html"].replace(OLD_TITLE, title));
      scenario = { plan: sameEdit(title) };
      result = await handleChange(request);
      assert.equal(result.status, "already_satisfied", `${title}: ${JSON.stringify(result)}`);
      assert.equal(prompts.repair.length, 0);
    }
    // Sin comillas: decide el modelo, igual que antes.
    resetSite();
    scenario = { plan: sameEdit(OLD_TITLE) };
    result = await handleChange("Cambia el título de la pestaña de la página de servicios a Servicios | Mi Empresa Monterrey");
    assert.equal(result.status, "already_satisfied", JSON.stringify(result));
    assert.equal(prompts.repair.length, 0);
    console.log("✓ Con el título ya puesto o sin comillas, sigue saliendo 'ya cumplido'.");
    // Quitar o "en lugar de": el texto entre comillas es el que sale; ausente, decide el modelo como antes.
    for (const request of ['Quita "Envío gratis"', 'Pon "Hola" en lugar de "Adiós"']) {
      resetSite();
      scenario = { plan: sameEdit(OLD_TITLE) };
      result = await handleChange(request);
      assert.equal(result.status, "already_satisfied", `${request}: ${JSON.stringify(result)}`);
      assert.equal(prompts.repair.length, 0, request);
      assert.equal(prompts.current.length, 1, request);
    }
    console.log("✓ Quitar o 'en lugar de' con el texto ausente no va a reparación.");

    console.log("\n--- Sitio grande: selección de contexto ---");
    resetSite();
    fs.mkdirSync(path.join(siteDir, "pages"));
    const filler = n => `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Página ${n}</title></head>` +
      `<body><main><h1>Relleno ${n}</h1><p>${`RELLENO-TEXTO-${n} `.repeat(150)}</p></main></body></html>`;
    for (let n = 1; n <= 30; n++) fs.writeFileSync(path.join(siteDir, `pages/relleno-${n}.html`), filler(n));
    scenario = { plan: [edit("contacto.html", "Horario: 9 a 18", "Horario: 10 a 19")] };
    result = await handleChange("En la página de contacto cambia el horario a 10 a 19");
    assert.equal(result.applied, true, JSON.stringify(result.verification));
    assert.deepEqual(result.modifiedFiles, ["contacto.html"]);
    assert.match(read("contacto.html"), /Horario: 10 a 19/);
    const plan = prompts.plan[0];
    assert.match(plan, /pages\/relleno-7\.html: pestaña «Página 7», h1 «Relleno 7»/, "el índice lista todas las páginas");
    assert.match(plan, /Horario: 9 a 18/, "la página pedida va completa");
    assert.match(plan, /styles\.css/, "el CSS cabe y se manda");
    assert.doesNotMatch(plan, /RELLENO-TEXTO-7/, "las páginas que no se piden no se mandan");
    assert.ok(plan.length < 70000, `prompt de ${plan.length} caracteres`);
    console.log("✓ 35 archivos: el modelo recibe el índice y solo contacto.html + CSS.");

    const before = readAll(siteDir);
    scenario = { plan: [{ file: "pages/relleno-3.html", content: "<p>inventado</p>" }] };
    const repairsBefore = prompts.repair.length;
    result = await handleChange("En la página de contacto cambia el horario");
    // Un plan inválido no aborta: se pide una reparación con el error (y un reintento) y, si sigue mal, se responde sin tocar el sitio.
    assert.equal(result.applied, false);
    assert.match(result.message, /Ruta no permitida.*relleno-3\.html/);
    assert.match(prompts.repair.at(-1), /Ruta no permitida/);
    assert.equal(prompts.repair.length, repairsBefore + 2);
    assert.deepEqual(readAll(siteDir), before);
    console.log("✓ Un archivo que no se mandó al modelo se repara o se rechaza sin tocar el sitio.");

    scenario = {
      plan: [edit("contacto.html", "Horario: 9 a 18", "Horario: 10 a 19")],
      repair: [{ file: "pages/relleno-3.html", content: "<p>inventado</p>" }],
      verify: false
    };
    result = await handleChange("En la página de contacto cambia el horario a 10 a 19");
    assert.equal(result.applied, false);
    assert.deepEqual(readAll(siteDir), before);
    console.log("✓ Una reparación con un archivo no visto cuenta como intento fallido y se restaura.");

    console.log("\n--- Selección de contexto (unidad) ---");
    const big = (n, extra = "") => `<html><head><title>${extra}</title></head><body>${"x".repeat(n)}</body></html>`;
    let ctx = selectContext("cambia el color del botón a verde", { "index.html": big(35000), "css/styles.css": "a{}".repeat(7500) });
    assert.ok("css/styles.css" in ctx.contextFiles, "un pedido de color lleva el CSS");
    ctx = selectContext("corrige la respuesta 2 del faq", { "index.html": big(35000), "faq.html": big(35000, "Preguntas") });
    assert.deepEqual(Object.keys(ctx.contextFiles), ["faq.html"]);
    // La página nombrada no se queda fuera porque el texto diga "Fuentes"; un pedido de estilo sí lleva el CSS.
    const conCss = { "index.html": big(14000), "servicios.html": big(14000, "Servicios"), "css/main.css": ".a{color:red}\n".repeat(3300) };
    for (const [request, file] of [
      ["En servicios.html cambia el título Servicios por Fuentes de agua", "servicios.html"],
      ["En servicios.html cambia el título Fuentes de agua por Cascadas", "servicios.html"],
      ['En servicios.html cambia "fondo de retiro" a "ahorro"', "servicios.html"],
      ["En servicios.html cambia el color de fondo del título", "css/main.css"],
      ["En servicios.html cambia el color de Servicios por rojo", "css/main.css"],
      ["En servicios.html por favor cambia el color de fondo a azul", "css/main.css"],
      ["En servicios.html cambia el negro por el color rojo", "css/main.css"],
      ["Cambia los títulos por un color azul", "css/main.css"]
    ]) assert.deepEqual(Object.keys(selectContext(request, conCss).contextFiles), [file], request);
    // El texto citado es el nombre de otra página: la nombrada va primero.
    const conFuentes = { ...conCss, "fuentes.html": big(14000, "Fuentes de agua") };
    assert.deepEqual(Object.keys(selectContext("En la página de servicios cambia el texto \"Fuentes de agua\" por \"Cascadas\"", conFuentes).contextFiles)[0], "servicios.html");
    // La otra página que menciona el pedido llega detrás de la nombrada, si cabe.
    const dosPaginas = { "index.html": big(20000, "Inicio"), "servicios.html": big(15000, "Servicios"), "contacto.html": big(15000, "Contacto"), "blog.html": big(15000, "Blog"), "css/main.css": ".a{color:red}\n".repeat(700) };
    for (const [request, expected] of [
      ["En contacto.html y servicios.html cambia el horario a 9-18", ["contacto.html", "css/main.css", "servicios.html"]],
      ["Copia el horario de servicios.html en contacto.html", ["contacto.html", "servicios.html", "css/main.css"]],
      ["En la portada pon el mismo horario que tiene contacto.html", ["index.html", "contacto.html", "css/main.css"]],
      ["Agrega a la página de servicios el teléfono y en blog.html también", ["blog.html", "servicios.html", "css/main.css"]]
    ]) assert.deepEqual(Object.keys(selectContext(request, dosPaginas).contextFiles).sort(), expected.sort(), request);
    console.log("✓ CSS primero en pedidos de estilo; 'faq' elige faq.html.");
    const { singlePageRequest, IMAGE_HINT } = require("../agente/changeVerifier");
    assert.equal(singlePageRequest(`Cambia el logo${IMAGE_HINT}: x.png (como blog/post.html, escribe ../x.png)`, PAGES), false,
      "la pista de imagen subida no convierte el pedido en uno de una sola página");
    assert.equal(singlePageRequest("Cambia el footer de la página de contacto", PAGES), true);
    assert.equal(singlePageRequest("Cambia el teléfono en todas las páginas", PAGES), false);
    // "solo" suelto ya no apaga la propagación; junto a una página sí.
    assert.equal(singlePageRequest("Cambia solo el color del botón", PAGES), false);
    assert.equal(singlePageRequest("Cambia únicamente el teléfono", PAGES), false);
    assert.equal(singlePageRequest("Cambia el footer solo en contacto", PAGES), true);
    assert.equal(singlePageRequest("Cambia el teléfono solo en el footer de contacto", PAGES), true);
    assert.equal(singlePageRequest("Cambia solo en el botón del color", PAGES), false);
    console.log("✓ La pista de imagen no cuenta como pedido; 'la página de contacto' sí.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
