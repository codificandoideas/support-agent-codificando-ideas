// Márgenes y tamaños: Solo editar los permite (solo medidas) y el navegador detecta si desbordan la página.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo funciones puras e inspectSite con siteDir propio
const { editOnlyIssues } = require("../agente/server");
const { overflowIssues } = require("../agente/changeVerifier");
const { inspectSite } = require("../agente/browser");

const original = {
  "index.html": `<html><head><style>h1{color:navy;margin-top:10px;font-size:2rem}</style></head><body><h1 class="mt-4 text-lg p-2 rounded-lg h-64 pe-auto" style="padding:4px;width:50%">Hola</h1><div class="mb-3 mb-md-4 g-4 mt-n3 fs-4 rounded md:w-1/2 max-w-md text-[40px] leading-tight border-2 btn-sm has-large-font-size" style="display:flex;gap:1rem;border:1px solid #000">x</div><svg width="40" height="40" viewBox="0 0 40 40"></svg><iframe src="https://www.youtube.com/embed/x" width="600" height="450"></iframe><p style="--i:2">y</p></body></html>`,
  "css/a.css": ".card{padding:1rem;display:flex;--gap:1rem;--c:#fff;--o:1;border-radius:4px;height:500px;max-width:960px;padding-left:var(--pad, 1rem);margin-left:0}"
};
const issues = (file, from, to) => editOnlyIssues(original, [{ file, content: original[file].replace(from, to) }]);
const ok = (...args) => assert.deepEqual(issues(...args), [], args.join(" → "));
const bad = (...args) => assert.ok(issues(...args).length > 0, args.join(" → "));

(async () => {
  ok("css/a.css", "padding:1rem", "padding:2rem 1rem");
  ok("css/a.css", "max-width:960px", "max-width:1200px !important");
  ok("css/a.css", "border-radius:4px", "border-radius:12px / 8px");
  ok("css/a.css", "--gap:1rem", "--gap:clamp(1rem, 2vw, 3rem)");
  ok("css/a.css", "var(--pad, 1rem)", "var(--pad, 2rem)");
  ok("css/a.css", "margin-left:0", "margin-left:-16px");
  ok("index.html", "margin-top:10px;font-size:2rem", "margin-top:40px;font-size:3rem");
  ok("index.html", "padding:4px;width:50%", "padding:8px 16px;width:60%");
  ok("index.html", "gap:1rem;border:1px solid #000", "gap:2rem;border:2px solid #e63946");
  ok("index.html", "mt-4 text-lg p-2 rounded-lg h-64", "mt-8 text-2xl p-[20px] rounded-xl h-96");
  ok("index.html", "mb-3 mb-md-4 g-4 mt-n3 fs-4 rounded md:w-1/2 max-w-md text-[40px] leading-tight border-2 btn-sm has-large-font-size",
    "mb-5 mb-md-5 g-5 mt-n5 fs-2 rounded-pill md:w-2/3 max-w-lg text-[56px] leading-snug border-4 btn-lg has-x-large-font-size");
  ok("index.html", '<svg width="40" height="40"', '<svg width="30" height="30"');
  ok("index.html", 'width="600" height="450"', 'width="100%" height="300"');
  console.log("✓ márgenes, espaciados, tamaños y clases de tamaño editables");

  bad("css/a.css", "display:flex", "display:block");
  bad("css/a.css", "padding:1rem", "padding:1rem;position:absolute");
  bad("css/a.css", "padding:1rem", "padding:expression(alert(1))");
  bad("css/a.css", "padding:1rem", "padding:1rem}body{display:none");
  bad("css/a.css", "--gap:1rem", "--gap:#fff"); // una variable de medida no pasa a color
  bad("css/a.css", "--c:#fff", "--c:2rem"); // ni una de color a medida
  bad("css/a.css", ".card{", ".card,body{");
  // Esconder o romper con medidas: 0, negativos, quitar o agregar declaraciones, variables sin unidad.
  bad("css/a.css", "padding:1rem", "padding:1rem;margin-bottom:24px"); // agregar
  bad("css/a.css", "height:500px;", ""); // quitar el alto del hero
  bad("css/a.css", "max-width:960px", "max-width:0");
  bad("css/a.css", "padding:1rem", "padding:-1rem");
  bad("css/a.css", "margin-left:0", "margin-left:-9999px");
  bad("css/a.css", "--o:1", "--o:0");
  bad("index.html", "margin-top:10px;font-size:2rem", "margin-top:10px;font-size:0");
  bad("index.html", "<h1 class", '<h1 style="font-size:0" class');
  bad("index.html", "h-64", "h-0");
  bad("index.html", "pe-auto", "pe-3"); // pointer-events, no padding
  bad("index.html", "--i:2", "--i:7");
  bad("index.html", "mt-4", "mb-4"); // cambiar el lado no es cambiar la medida
  bad("index.html", "mt-4 text-lg", "mt-4 text-lg hidden");
  console.log("✓ maquetación, selectores y valores que no son medidas siguen bloqueados");

  // Desborde: solo cuenta si antes no había scroll horizontal en ese ancho.
  const page = (desktop, mobile) => ({ "index.html": { snapshot: { overflow: { desktop, mobile } } } });
  assert.deepEqual(overflowIssues(page(false, false), page(false, false)), []);
  assert.deepEqual(overflowIssues(page(false, true), page(false, true)), []);
  assert.match(overflowIssues(page(false, false), page(false, true)).join(), /celular/);
  console.log("✓ overflowIssues solo marca desbordes nuevos");

  const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "tamanos-"));
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "tamanos-shots-"));
  try {
    const html = width => `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width"><style>body{margin:0} .box{width:${width}}</style></head><body><div class="box">x</div></body></html>`;
    fs.writeFileSync(path.join(siteDir, "index.html"), html("300px"));
    const before = await inspectSite("antes", { siteDir, screenshotDir: shots });
    fs.writeFileSync(path.join(siteDir, "index.html"), html("600px"));
    const after = await inspectSite("despues", { siteDir, screenshotDir: shots });
    assert.deepEqual(before.pages["index.html"].snapshot.overflow, { desktop: false, mobile: false });
    assert.deepEqual(after.pages["index.html"].snapshot.overflow, { desktop: false, mobile: true });
    assert.equal(overflowIssues(before.pages, after.pages).length, 1);
    // Sin meta viewport el celular dibuja a 980 px: no se mide (evita falsos desbordes).
    fs.writeFileSync(path.join(siteDir, "index.html"), html("600px").replace('<meta name="viewport" content="width=device-width">', ""));
    const noMeta = await inspectSite("sinmeta", { siteDir, screenshotDir: shots });
    assert.deepEqual(noMeta.pages["index.html"].snapshot.overflow, { desktop: false });
    console.log("✓ el navegador detecta que un ancho nuevo desborda en celular");
  } finally {
    fs.rmSync(siteDir, { recursive: true, force: true });
    fs.rmSync(shots, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
