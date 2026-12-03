// Inspección por origen interceptado (SITE_ORIGIN): fetch/XHR del sitio cargan y no se sale de siteDir.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { inspectSite } = require("../agente/browser");

(async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "inspeccion-http-"));
  const siteDir = path.join(tempRoot, "a", "sitio");
  const shots = path.join(tempRoot, "shots");
  try {
    fs.mkdirSync(path.join(siteDir, "partes"), { recursive: true });
    fs.mkdirSync(shots);
    // Archivo real fuera de siteDir: no debe llegar a la página.
    fs.writeFileSync(path.join(tempRoot, "secreto.txt"), "SECRETO-FUERA-DEL-SITIO");
    fs.writeFileSync(path.join(siteDir, "partes/header.html"), "<nav>Menú cargado por XHR</nav>");
    fs.writeFileSync(path.join(siteDir, "partes/footer.html"), "Pie cargado por fetch");
    fs.mkdirSync(path.join(siteDir, "blog"));
    fs.writeFileSync(path.join(siteDir, "blog/index.html"), "<p>blog</p>");
    // Enlace simbólico dentro del sitio que apunta fuera: tampoco se sirve.
    fs.symlinkSync(path.join(tempRoot, "secreto.txt"), path.join(siteDir, "enlace.txt"));

    const html = (body, script = "") => `<!DOCTYPE html><html><head><title>t</title></head><body>${body}<script>${script}</script></body></html>`;
    // (a) header por XHR síncrono y footer por fetch, ambos relativos a la raíz.
    fs.writeFileSync(path.join(siteDir, "index.html"), html(`<header id="h"></header><h1>Inicio</h1><p id="s"></p><footer id="f"></footer>`, `
      const xhr = new XMLHttpRequest(); xhr.open("GET", "/partes/header.html", false); xhr.send();
      document.getElementById("h").innerHTML = xhr.responseText;
      fetch("/partes/footer.html").then(r => r.text()).then(t => { document.getElementById("f").textContent = t; });
      const sec = new XMLHttpRequest(); sec.open("GET", "/blog/", false); sec.send();
      document.getElementById("s").textContent = "carpeta " + sec.status + (window.isSecureContext ? " contexto seguro" : "");`));
    // (b) "..%2f" codificado intenta salir de siteDir.
    fs.writeFileSync(path.join(siteDir, "fuera.html"), html(`<h1>Fuera</h1><p id="r">pendiente</p>`, `
      for (const url of ["/..%2f..%2fsecreto.txt", "/enlace.txt"]) {
        const xhr = new XMLHttpRequest(); xhr.open("GET", url, false); xhr.send();
        document.getElementById("r").textContent += " " + xhr.status + ":" + xhr.responseText;
      }
      fetch("/..%2f..%2fsecreto.txt").then(async r => { document.getElementById("r").textContent += " fetch " + r.status + ":" + await r.text(); });`));
    // UTF-8 sin <meta charset>: se lee bien (sin charset Chromium usaría windows-1252).
    fs.writeFileSync(path.join(siteDir, "acentos.html"), "<!DOCTYPE html><html><head><title>Menú</title></head><body><h1>Menú Ñandú</h1></body></html>");
    // (c) recurso propio que no existe.
    fs.writeFileSync(path.join(siteDir, "falta.html"), html(`<h1>Falta</h1><img src="/img/falta.png" alt="x">`));

    const result = await inspectSite("http", { siteDir, screenshotDir: shots, pages: ["index.html", "fuera.html", "falta.html", "acentos.html"] });
    const { pages } = result;

    assert.match(pages["index.html"].snapshot.bodyText, /Menú cargado por XHR/);
    assert.match(pages["index.html"].snapshot.bodyText, /Pie cargado por fetch/);
    assert.deepEqual(pages["index.html"].browserErrors, []);
    assert.deepEqual(pages["index.html"].failedRequests, []);
    assert.match(pages["index.html"].snapshot.bodyText, /carpeta 200 contexto seguro/);
    console.log("✓ header por XHR síncrono y footer por fetch aparecen, sin errores; blog/ sirve su index.html y hay contexto seguro");

    assert.doesNotMatch(JSON.stringify(pages["fuera.html"].snapshot), /SECRETO/);
    assert.match(pages["fuera.html"].snapshot.bodyText, / 404: 404: fetch 404:$/);
    assert.ok(pages["fuera.html"].failedRequests.some(request => request.status === 404), JSON.stringify(pages["fuera.html"].failedRequests));
    console.log("✓ ..%2f y un enlace simbólico hacia fuera del sitio dan 404 y no filtra el archivo");

    assert.ok(pages["falta.html"].failedRequests.some(request => request.url.endsWith("/img/falta.png") && request.status === 404),
      JSON.stringify(pages["falta.html"].failedRequests));
    console.log("✓ un recurso propio inexistente sigue en failedRequests con 404");

    assert.equal(pages["acentos.html"].snapshot.title, "Menú");
    assert.match(pages["acentos.html"].snapshot.bodyText, /Menú Ñandú/);
    console.log("✓ HTML en UTF-8 sin <meta charset> se lee bien");

    console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch(error => {
  console.error("PRUEBA FALLIDA:", error);
  process.exit(1);
});
