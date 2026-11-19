const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "client-content-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(siteDir);
// El valor por defecto: contenido.md junto a la carpeta del sitio.
const contentFile = path.join(tempRoot, "contenido.md");
const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "contenido.md"), "utf8");

const html = heading => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Panadería</title></head>
<body><main><h1>${heading}</h1></main></body>
</html>`;

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1";
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.AGENT_PREVIEW_DIR = path.join(tempRoot, "previews");
delete process.env.AGENT_CONTENT_FILE;
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
let prompts = [];
let rejectFirstReview = false;
let noChanges = false;

const reply = data => ({ ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" });
const plan = { explanation: "ok", changes: [{ file: "index.html", content: html("Nuevo") }], completedTasks: ["h1"], limitations: [] };

global.fetch = async (url, options) => {
  if (url !== process.env.OLLAMA_URL) return originalFetch(url, options);
  const { messages } = JSON.parse(options.body);
  const system = messages[0].content;
  const role = system.includes("agente de mantenimiento web") ? "editor"
    : system.includes("revisor independiente") ? "reviewer"
    : system.includes("Corrige una propuesta") ? "repair"
    : system.includes("verificador independiente") ? "verifier"
    : system.includes("estado ACTUAL del sitio") ? "current" : null;
  if (!role) throw new Error("Prompt no reconocido: " + system.slice(0, 80));
  prompts.push({ role, messages });
  if (role === "editor" || role === "repair") return reply(noChanges ? { ...plan, changes: [] } : plan);
  if (role === "reviewer") {
    const approved = !rejectFirstReview;
    rejectFirstReview = false;
    return reply({ approved, issues: approved ? [] : ["Falta algo."], review: "prueba" });
  }
  return reply({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
};

const { server, selectContext } = require("../agente/server");
let base;

async function requestChange() {
  fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
  prompts = [];
  const response = await originalFetch(`${base}/api/change`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instruction: "Cambia el h1 a Nuevo" })
  });
  return { status: response.status, json: await response.json() };
}

const text = (role, list = prompts) => list.filter(p => p.role === role).map(p => JSON.stringify(p.messages)).join("\n");
// Referencia fija: prompt del editor de antes de AGENT_CONTENT_FILE (generado desde 09a4afc; actualizado al pasar a buscar/reemplazar).
const editorPromptBefore = require("./fixtures/prompt-editor-sin-contenido.json");
const section = content => `CONTENIDO OFICIAL DEL CLIENTE:\nUsa estos datos tal cual cuando la solicitud los involucre. No inventes precios, teléfonos, horarios ni datos que no estén aquí o en la solicitud.\n${content.trim()}\n\n`;

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  console.log("\n--- Con contenido oficial ---");
  fs.writeFileSync(contentFile, fixture);
  rejectFirstReview = true; // fuerza también la reparación
  let result = await requestChange();
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const withContent = prompts;
  for (const role of ["editor", "reviewer", "repair", "verifier"]) {
    const sent = text(role);
    assert.ok(sent, `no hubo llamada al ${role}`);
    assert.ok(sent.includes("CONTENIDO OFICIAL DEL CLIENTE"), `${role} sin la sección`);
    assert.ok(sent.includes("Marraqueta (kg): $2.490"), `${role} sin el contenido`);
    assert.ok(sent.includes("No inventes precios, teléfonos, horarios"), `${role} sin la regla`);
  }
  assert.ok(text("verifier").includes("contradiga el CONTENIDO OFICIAL"));
  console.log("✓ Editor, revisor, reparación y verificador reciben el contenido oficial.");

  console.log("\n--- El archivo cambia entre solicitudes ---");
  const updated = fixture.replace("$2.490", "$2.790");
  fs.writeFileSync(contentFile, updated);
  result = await requestChange();
  assert.equal(result.status, 200, JSON.stringify(result.json));
  assert.ok(text("editor").includes("$2.790") && !text("editor").includes("$2.490"));
  assert.ok(text("verifier").includes("$2.790"));
  console.log("✓ La segunda solicitud usa el contenido nuevo sin reiniciar.");

  console.log("\n--- Sin archivo ---");
  fs.rmSync(contentFile);
  result = await requestChange();
  assert.equal(result.status, 200, JSON.stringify(result.json));
  const editorWithout = prompts.find(p => p.role === "editor").messages;
  assert.ok(!JSON.stringify(prompts).includes("CONTENIDO OFICIAL"));
  // Sitio de una sola página y pequeño: el editor recibe index.html completo y sin índice de páginas.
  assert.deepEqual(editorWithout, editorPromptBefore);
  assert.ok(withContent.find(p => p.role === "editor").messages[1].content.includes(section(fixture)));
  console.log("✓ Sin archivo, el prompt del editor no cambia.");

  console.log("\n--- Más de 20.000 caracteres ---");
  fs.writeFileSync(contentFile, "x".repeat(20001));
  result = await requestChange();
  assert.equal(result.status, 400);
  assert.equal(result.json.success, false);
  assert.match(result.json.error, /20001 caracteres; el máximo es 20000/);
  assert.equal(prompts.length, 0, "no debe llamar al modelo");
  assert.equal(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), html("Original"));
  console.log("✓ Se rechaza con 400 y un mensaje claro, sin tocar el sitio.");

  // Caracteres reales, no unidades UTF-16.
  fs.writeFileSync(contentFile, "😀".repeat(10000) + "x".repeat(10001));
  result = await requestChange();
  assert.equal(result.status, 400);
  assert.match(result.json.error, /20001 caracteres/);
  console.log("✓ Un emoji cuenta como un carácter.");

  // Archivo enorme: se rechaza por tamaño sin leerlo (antes tumbaba el proceso por memoria).
  fs.writeFileSync(contentFile, "x".repeat(20000 * 4 + 1));
  result = await requestChange();
  assert.equal(result.status, 400);
  assert.match(result.json.error, /más de 20000 caracteres; el máximo es 20000/);
  assert.equal(prompts.length, 0);
  console.log("✓ Un archivo enorme se rechaza por tamaño antes de leerlo.");

  console.log("\n--- Archivo ilegible ---");
  fs.rmSync(contentFile);
  fs.mkdirSync(contentFile);
  result = await requestChange();
  assert.equal(result.status, 500);
  assert.match(result.json.error, /No se pudo leer el contenido oficial.*EISDIR/);
  assert.equal(prompts.length, 0);
  fs.rmdirSync(contentFile);
  console.log("✓ Una carpeta en lugar del archivo da un error claro.");

  console.log("\n--- Sin cambios: verificación del estado actual ---");
  fs.writeFileSync(contentFile, fixture);
  noChanges = true;
  result = await requestChange();
  noChanges = false;
  assert.ok(text("current").includes("Marraqueta (kg): $2.490"), "verifyCurrentState sin el contenido");
  assert.ok(text("current").includes("Si un dato que la solicitud involucra contradice el CONTENIDO OFICIAL"));
  fs.rmSync(contentFile);
  console.log("✓ El verificador del estado actual también recibe el contenido oficial.");

  console.log("\n--- Extensión no permitida ---");
  const bad = spawnSync(process.execPath, ["-e", "require('./agente/server')"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, AGENT_CONTENT_FILE: path.join(tempRoot, "contenido.docx") },
    encoding: "utf8"
  });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /AGENT_CONTENT_FILE debe ser \.md, \.txt o \.json/);
  console.log("✓ Una extensión no permitida impide arrancar con un error claro.");

  console.log("\n--- Presupuesto del prompt ---");
  const files = { "index.html": "a".repeat(50000), "css/styles.css": "b".repeat(9000) };
  assert.equal(Object.keys(selectContext("cambia el h1", files).contextFiles).length, 2);
  assert.deepEqual(Object.keys(selectContext("cambia el h1", files, 20000).contextFiles), ["index.html"]);
  console.log("✓ El contenido oficial se descuenta del presupuesto de archivos.");

  console.log("\nCONTENIDO OFICIAL DEL CLIENTE: SUPERADA.");
}

main()
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:");
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    server.close();
    global.fetch = originalFetch;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
