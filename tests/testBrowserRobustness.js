// Una URL mal codificada en el sitio del cliente no debe tumbar el proceso (antes: URIError sin capturar en page.route).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { inspectSite } = require("../agente/browser");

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
  } finally {
    fs.rmSync(siteDir, { recursive: true, force: true });
    fs.rmSync(shots, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
