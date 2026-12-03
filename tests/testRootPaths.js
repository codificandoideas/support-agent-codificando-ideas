// Rutas que empiezan con "/": inspección (https interceptado), vista previa y validador.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo funciones puras e inspectSite con siteDir propio
const { editOnlyIssues, rootToPrefix } = require("../agente/server");
const { inspectSite } = require("../agente/browser");

(async () => {
  // 1. Vista previa: los "/" del HTML y CSS pasan a /preview/<id>/; "//cdn" y relativos no se tocan.
  const prefix = "/preview/abc/";
  assert.equal(
    rootToPrefix(`<link href="/css/a.css"><img src='/img/a.png' srcset="/img/a.png 1x, /img/b.png 2x"><a href=/contacto.html><script src="//cdn.x/y.js"></script><img src="img/c.png">`, prefix),
    `<link href="/preview/abc/css/a.css"><img src='/preview/abc/img/a.png' srcset="/preview/abc/img/a.png 1x, /preview/abc/img/b.png 2x"><a href=/preview/abc/contacto.html><script src="//cdn.x/y.js"></script><img src="img/c.png">`
  );
  assert.equal(rootToPrefix(`h1{background:url("/img/a.png")} p{background:url(//x/y.png)}`, prefix),
    `h1{background:url("/preview/abc/img/a.png")} p{background:url(//x/y.png)}`);
  console.log("OK vista previa reescribe rutas desde la raíz");

  // 2. Validador: "/" solo se acepta si el sitio ya usaba rutas desde la raíz.
  const rel = { "index.html": `<html><body><img src="img/a.png"><img src="img/b.png"></body></html>` };
  const abs = { "index.html": `<html><body><img src="/img/a.png"><img src="/img/b.png"></body></html>` };
  assert.match(editOnlyIssues(rel, [{ file: "index.html", content: rel["index.html"].replace("img/a.png", "/img/b.png") }]).join(), /empieza con "\/"/);
  assert.deepEqual(editOnlyIssues(abs, [{ file: "index.html", content: abs["index.html"].replace("/img/a.png", "/img/b.png") }]), []);
  assert.deepEqual(editOnlyIssues(abs, [{ file: "index.html", content: abs["index.html"].replace("/img/a.png", "/assets/uploads/x.png") }], ["assets/uploads/x.png"]), []);
  assert.match(editOnlyIssues(abs, [{ file: "index.html", content: abs["index.html"].replace("/img/a.png", "/img/inventada.png") }]).join(), /no es del sitio/);
  console.log("OK validador acepta \"/\" en sitios que ya lo usan");

  // 3. Inspección: CSS e imágenes con "/" cargan desde la raíz del sitio, también desde una subcarpeta.
  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "rutas-raiz-"));
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "rutas-raiz-shots-"));
  try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
    fs.mkdirSync(path.join(siteDir, "img"));
    fs.mkdirSync(path.join(siteDir, "css"));
    fs.mkdirSync(path.join(siteDir, "blog"));
    fs.writeFileSync(path.join(siteDir, "img/a.png"), png);
    fs.writeFileSync(path.join(siteDir, "css/a.css"), "h1 { color: rgb(1, 2, 3); }");
    const page = `<!DOCTYPE html><html><head><link rel="stylesheet" href="/css/a.css"></head><body><h1>Hola</h1><img src="/img/a.png" alt="a"><a href="/blog/post.html">Post</a></body></html>`;
    fs.writeFileSync(path.join(siteDir, "index.html"), page);
    fs.writeFileSync(path.join(siteDir, "blog/post.html"), page.replace("/blog/post.html", "/index.html"));
    const result = await inspectSite("rutas", { siteDir, screenshotDir: shots, pages: ["index.html", "blog/post.html"] });
    assert.deepEqual(result.failedRequests, []);
    // Y lo que de verdad no existe sigue fallando.
    fs.writeFileSync(path.join(siteDir, "index.html"), page.replace("/img/a.png", "/img/falta.png"));
    const broken = await inspectSite("rutas2", { siteDir, screenshotDir: shots });
    assert.ok(broken.failedRequests.some(request => request.url.endsWith("/img/falta.png")), JSON.stringify(broken.failedRequests));
    console.log("OK inspección carga rutas desde la raíz y detecta las que faltan");
  } finally {
    fs.rmSync(siteDir, { recursive: true, force: true });
    fs.rmSync(shots, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
