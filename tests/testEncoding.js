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

let target = "index.html";
let verifyOk = true;
const prompts = [];

function reply(data) {
  return { ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" };
}

global.fetch = async (_url, options) => {
  const prompt = JSON.parse(options.body).messages.map(message => message.content).join("\n");
  prompts.push(prompt);
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta de cambios web")) {
    const find = target === "index.html" ? "Encabezado original" : "Mañana";
    return reply({ explanation: "Cambio", changes: [{ file: target, edits: [{ find, replace: "Encabezado nuevo" }] }] });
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

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
