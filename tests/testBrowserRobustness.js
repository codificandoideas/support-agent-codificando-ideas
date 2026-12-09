// Una URL mal codificada en el sitio del cliente no debe tumbar el proceso (antes: URIError sin capturar en page.route).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Tope bajo para la página colgada; la de URLs raras tarda bastante menos.
process.env.AGENT_INSPECT_TIMEOUT_MS = "10000";
const hungRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pagina-colgada-"));
process.env.AGENT_SITE_DIR = path.join(hungRoot, "site");
process.env.AGENT_DIRECT_MODE = "1";
process.env.AGENT_BACKUP_DIR = path.join(hungRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(hungRoot, "screenshots");
process.env.AGENT_PREVIEW_DIR = path.join(hungRoot, "previews");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
fs.mkdirSync(process.env.AGENT_SITE_DIR);
const { inspectSite } = require("../agente/browser");
const { server } = require("../agente/server");
const { postChange } = require("./changeResult");

(async () => {
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "urls-raras-"));
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "urls-raras-shots-"));
  try {
    // Desde la raíz ("/img/...") pasa por el handler de page.route; relativa, por la carga normal; también enlaces y canonical.
    fs.writeFileSync(path.join(siteDir, "index.html"), `<!DOCTYPE html><html><head>
<link rel="canonical" href="https://cliente.com/%E0%A4%A">
<link rel="stylesheet" href="/css/%E0%A4%A.css"><link rel="stylesheet" href="%E0%A4%A.css">
</head><body><h1>Hola</h1><img src="/img/%E0%A4%A.png" alt="a"><img src="//%E0%A4%A/x.png" alt="b">
<a href="/%E0%A4%A.html">roto</a><a href="https://cliente.com/%E0%A4%A.html">otro</a></body></html>`);

    const result = await inspectSite("urls-raras", { siteDir, screenshotDir: shots });
    assert.equal(result.snapshot.headings[0].text, "Hola");
    // Los recursos rotos se siguen reportando: el arreglo no esconde fallos.
    assert.ok(result.failedRequests.some(request => request.url.includes("/img/%E0%A4%A.png")), JSON.stringify(result.failedRequests));
    console.log("✓ inspectSite termina y reporta las URLs mal codificadas sin tumbar el proceso");

    // El tope es por página: una subpágina colgada queda como aviso y el resto se inspecciona.
    fs.writeFileSync(path.join(siteDir, "colgada.html"), `<!DOCTYPE html><html><head><title>Colgada</title></head>
<body><h1>Colgada</h1><script>addEventListener("load", () => setTimeout(() => { while (true) {} }, 0));</script></body></html>`);
    fs.writeFileSync(path.join(siteDir, "otra.html"), `<!DOCTYPE html><html><head><title>Otra</title></head><body><h1>Otra</h1></body></html>`);
    const multi = await inspectSite("subpagina-colgada", { siteDir, screenshotDir: shots, pages: ["index.html", "colgada.html", "otra.html"] });
    assert.equal(multi.snapshot.headings[0].text, "Hola");
    assert.match(multi.pages["colgada.html"].browserErrors[0], /No se pudo cargar la página: La página no respondió a tiempo/);
    assert.equal(multi.pages["otra.html"].snapshot.headings[0].text, "Otra");
    console.log("✓ Una subpágina colgada no tumba la inspección de las demás");

    // Un while(true) tras el load cuelga page.evaluate: el cambio debe fallar por el tope y soltar el candado.
    fs.writeFileSync(path.join(process.env.AGENT_SITE_DIR, "index.html"), `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Colgada</title></head>
<body><h1>Colgada</h1><script>addEventListener("load", () => setTimeout(() => { while (true) {} }, 0));</script></body></html>`);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const started = Date.now();
    const first = await postChange(base, { instruction: "Cambia el título." });
    assert.equal(first.body.error, "La página no respondió a tiempo.", JSON.stringify(first.body));
    assert.ok(Date.now() - started < 30000, `tardó ${Date.now() - started} ms`);
    const second = await postChange(base, { instruction: "Cambia el título otra vez." });
    assert.notEqual(second.status, 409, JSON.stringify(second.body));
    assert.equal(second.body.error, "La página no respondió a tiempo.", JSON.stringify(second.body));
    console.log("✓ Una página con while(true) corta la inspección a tiempo y libera el candado");
  } finally {
    server.close();
    fs.rmSync(siteDir, { recursive: true, force: true });
    fs.rmSync(shots, { recursive: true, force: true });
    fs.rmSync(hungRoot, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
