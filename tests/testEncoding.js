// Un .html en latin1 queda fuera del modelo, no se puede editar y sigue idéntico en bytes tras aplicar o restaurar.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

process.env.AGENT_EDIT_ONLY = "0";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "encoding-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(siteDir, { recursive: true });

const originalHTML = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>Encabezado original</h1></main></body>
</html>`;
const latinBytes = Buffer.from(`<!DOCTYPE html>
<html lang="es"><head><meta charset="ISO-8859-1"><title>Montaña</title></head>
<body><h1>Mañana</h1></body></html>`, "latin1");

fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);
fs.writeFileSync(path.join(siteDir, "latin.html"), latinBytes);

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1";
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.AGENT_PORT = "0";
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";
// Sitio "grande" con 3 páginas UTF-8: así se prueba la elección de páginas de modelSite.
process.env.AGENT_MAX_FILES = "2";

let target = "index.html";
let verifyOk = true;
let edit = null;
let extra = {};
const prompts = [];

function reply(data) {
  return { ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" };
}

global.fetch = async (_url, options) => {
  const prompt = JSON.parse(options.body).messages.map(message => message.content).join("\n");
  prompts.push(prompt);
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta de cambios web")) {
    const find = target === "latin.html" ? "Mañana" : "Encabezado original";
    return reply({ explanation: "Cambio", ...extra, changes: [{ file: target, edits: [edit ?? { find, replace: "Encabezado nuevo" }] }] });
  }
  if (prompt.includes("revisor independiente de cambios web")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente de modificaciones web")) {
    return reply(verifyOk
      ? { approved: true, issues: [], review: "ok", verifiedTasks: ["Encabezado"], unverifiedTasks: [] }
      : { approved: false, issues: ["No se ve el cambio."], review: "no" });
  }
  throw new Error("Solicitud no reconocida: " + prompt.slice(0, 80));
};

const { handleChange } = require("../agente/server");
const latinIntact = () => assert.ok(fs.readFileSync(path.join(siteDir, "latin.html")).equals(latinBytes), "latin.html cambió de bytes.");

(async () => {
  try {
    // 1. Cambio aplicado en otra página: el latin1 no llega al modelo y no cambia.
    let result = await handleChange("Cambia el encabezado");
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(result.modifiedFiles, ["index.html"]);
    assert.ok(prompts.length && prompts.every(prompt => !prompt.includes("latin.html")), "latin.html no debe estar en el contexto del modelo.");
    latinIntact();
    console.log("✓ Cambio aplicado: latin.html fuera del modelo e idéntico en bytes.");

    // 2. Verificación siempre rechazada: se restaura y el latin1 sigue ahí, igual.
    fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);
    verifyOk = false;
    result = await handleChange("Cambia el encabezado");
    assert.equal(result.success, false);
    assert.equal(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), originalHTML, "index.html debió restaurarse.");
    latinIntact();
    console.log("✓ Restauración: latin.html no se borró ni se reescribió.");

    // 3. Una propuesta que edita el latin1 se rechaza con el motivo.
    target = "latin.html";
    result = await handleChange("Cambia el encabezado de latin.html");
    assert.equal(result.success, false);
    assert.match(JSON.stringify(result), /El archivo latin\.html no está en UTF-8; conviértelo antes de pedir cambios en él\./);
    latinIntact();
    console.log("✓ Editar latin.html se rechaza con el motivo.");

    // 4. El modelo real no conoce latin.html y propondría index.html: se rechaza antes de llamarlo.
    target = "index.html";
    verifyOk = true;
    prompts.length = 0;
    result = await handleChange("Cambia el título de latin.html");
    assert.equal(result.success, false);
    assert.equal(result.applied, false);
    assert.match(result.message, /El archivo latin\.html no está en UTF-8/);
    assert.equal(prompts.length, 0, "No debió llamarse al modelo.");
    assert.equal(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), originalHTML, "index.html no debió cambiar.");
    latinIntact();
    console.log("✓ Pedido que nombra latin.html no cae en index.html.");

    // 4b. Entre comillas tipográficas o paréntesis, al final de la frase, con / o como URL también se reconoce.
    for (const instruction of ["Cambia el título de «latin.html»", "Cambia el título (latin.html)", "Cambia el título de “latin.html”",
      "Cambia el título de latin.html.", "Cambia el título de /latin.html", "Cambia el título de ./latin.html", "Corrige https://misitio.com/latin.html"]) {
      result = await handleChange(instruction);
      assert.equal(result.status, "not_utf8", instruction);
    }
    assert.equal(prompts.length, 0, "No debió llamarse al modelo.");
    console.log("✓ «latin.html», (latin.html) y “latin.html” se rechazan antes del modelo.");

    // 4c. Con el host sin esquema delante o con "../" también.
    for (const instruction of ["Cambia misitio.com/latin.html", "Cambia www.misitio.com/latin.html", "Cambia el título de ../latin.html"]) {
      result = await handleChange(instruction);
      assert.equal(result.status, "not_utf8", instruction);
    }
    assert.equal(prompts.length, 0, "No debió llamarse al modelo.");
    console.log("✓ misitio.com/latin.html y ../latin.html se rechazan antes del modelo.");

    // 5. Pedido en todas las páginas: se aplica y avisa que latin.html quedó sin cambiar.
    result = await handleChange("Cambia el encabezado en todas las páginas");
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.limitations.includes("No se cambiaron estas páginas porque no están en UTF-8: latin.html"), JSON.stringify(result.limitations));
    latinIntact();
    console.log("✓ Cambio en todo el sitio avisa de latin.html en limitations.");

    // 5b. Footer sin otra página UTF-8 a la que propagar: avisa igual; limitations en texto no se parte en letras.
    fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML.replace("</body>", "<footer>Tel 111</footer></body>"));
    edit = { find: "Tel 111", replace: "Tel 222" };
    extra = { limitations: "No se puede cambiar el logo" };
    result = await handleChange("Cambia el teléfono del footer");
    assert.equal(result.success, true, JSON.stringify(result));
    assert.deepEqual(result.limitations, ["No se puede cambiar el logo", "No se cambiaron estas páginas porque no están en UTF-8: latin.html"]);
    edit = null;
    extra = {};
    latinIntact();
    console.log("✓ Cambio de footer avisa de latin.html aunque no haya a dónde propagar.");

    // 6. "mi-latin.html" no es "latin.html": el pedido no se rechaza.
    fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);
    fs.writeFileSync(path.join(siteDir, "mi-latin.html"), originalHTML);
    target = "mi-latin.html";
    result = await handleChange("Cambia el encabezado de mi-latin.html");
    assert.notEqual(result.status, "not_utf8", JSON.stringify(result));
    assert.equal(result.success, true, JSON.stringify(result));
    latinIntact();
    console.log("✓ Pedido sobre mi-latin.html no se confunde con latin.html.");

    // 6b. "blog/latin.html" (UTF-8) no es "latin.html": se compara la ruta completa.
    fs.mkdirSync(path.join(siteDir, "blog"), { recursive: true });
    fs.writeFileSync(path.join(siteDir, "blog/latin.html"), originalHTML);
    target = "blog/latin.html";
    result = await handleChange("Cambia el encabezado de blog/latin.html");
    assert.notEqual(result.status, "not_utf8", JSON.stringify(result));
    latinIntact();
    console.log("✓ Pedido sobre blog/latin.html no se confunde con latin.html.");

    // 6c. Un .css no UTF-8 no sale en el aviso de páginas sin cambiar.
    fs.rmSync(path.join(siteDir, "blog"), { recursive: true, force: true });
    fs.writeFileSync(path.join(siteDir, "estilo.css"), Buffer.from("/* Mañana */ h1 { color: red; }", "latin1"));
    target = "index.html";
    result = await handleChange("Cambia el encabezado en todas las páginas");
    assert.equal(result.success, true, JSON.stringify(result));
    assert.ok(result.limitations.includes("No se cambiaron estas páginas porque no están en UTF-8: latin.html"), JSON.stringify(result.limitations));
    fs.rmSync(path.join(siteDir, "estilo.css"));
    console.log("✓ El aviso de no UTF-8 lista solo páginas .html.");

    // 7. index.html en latin1 en un sitio grande sin página nombrada: motivo claro, no "no existe".
    fs.writeFileSync(path.join(siteDir, "index.html"), latinBytes);
    for (const page of ["a.html", "b.html"]) fs.writeFileSync(path.join(siteDir, page), originalHTML);
    target = "index.html";
    prompts.length = 0;
    // En modo directo el error sale como excepción.
    result = await handleChange("Cambia el encabezado").catch(error => ({ success: false, message: error.message }));
    assert.equal(result.success, false);
    assert.match(JSON.stringify(result), /index\.html no está en UTF-8; conviértelo o nombra otra página\./);
    assert.equal(prompts.length, 0, "No debió llamarse al modelo.");
    console.log("✓ index.html en latin1 da el motivo correcto.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
