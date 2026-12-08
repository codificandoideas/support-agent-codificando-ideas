// Caso 14 del bench: "Agrega una sección nueva de testimonios" hace que gemma entre en bucle (Ollama 500 "repeat limit"
// dos veces). Eso es un "no se pudo" sin tocar nada, no un error técnico; cualquier otro fallo de Ollama sigue siendo error.
// Ollama simulado; Playwright real (inspección previa).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "model-loop-test-"));
const siteDir = path.join(tempRoot, "sitio");

let editorReply = null;
let calls = {};

function readAll(dir, prefix = "") {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, readAll(path.join(dir, entry.name), relative));
    else files[relative] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  return files;
}

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const system = JSON.parse(body).messages[0].content;
    const stage = [["Eres un agente de mantenimiento web", "plan"], ["Eres un revisor independiente", "review"],
      ["Corrige una propuesta de cambios web", "repair"], ["verificador", "verify"]].find(([key]) => system.includes(key))?.[1] || "other";
    calls[stage] = (calls[stage] || 0) + 1;
    if (stage !== "plan") {
      res.writeHead(500);
      return res.end('{"error":"no debía llamarse"}');
    }
    const [status, payload] = editorReply();
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
  });
});

const REPEAT = () => [500, { error: "prediction aborted, token repeat limit reached" }];
const LENGTH = () => [200, { done_reason: "length", message: { content: "{\"changes\": [" } }];

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  process.env.AGENT_SITE_DIR = siteDir;
  process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
  process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
  process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.AGENT_PORT = "0";
  const { handleChange } = require("../agente/server");
  const { NUM_PREDICT } = require("../agente/changeVerifier");

  try {
    // (a) El plan se repite dos veces: se responde como rechazo y no se toca nada.
    const before = readAll(siteDir);
    calls = {};
    editorReply = REPEAT;
    const result = await handleChange("Agrega una sección nueva de testimonios en la portada");
    assert.equal(result.applied, false);
    assert.equal(result.success, false);
    assert.equal(result.status, "model_loop");
    assert.match(result.limitations[0], /agregar secciones o bloques nuevos no se puede/);
    assert.deepEqual(readAll(siteDir), before);
    assert.deepEqual(calls, { plan: 2 });
    assert.ok(!fs.existsSync(process.env.AGENT_BACKUP_DIR) || fs.readdirSync(process.env.AGENT_BACKUP_DIR).length === 0, "sin respaldo");
    console.log("✓ (a) plan en bucle: rechazo model_loop, sitio intacto, sin revisión/reparación/verificación");

    // (b) Otro 500 sigue siendo error.
    editorReply = () => [500, { error: "otro error" }];
    await assert.rejects(handleChange("Agrega una sección nueva de testimonios en la portada"), /Ollama respondió 500/);
    console.log("✓ (b) otro 500 de Ollama sigue siendo error");

    // (c) Página que no cabe en la respuesta: sigue el error específico.
    const index = path.join(siteDir, "index.html");
    fs.writeFileSync(index, fs.readFileSync(index, "utf8").replace("</main>",
      Array.from({ length: 400 }, (_, i) => `        <p>Párrafo de relleno número ${i}.</p>`).join("\n") + "\n    </main>"));
    assert.ok(fs.statSync(index).size > NUM_PREDICT * 3);
    // Con página grande, un bucle por repetición sigue siendo "no se pudo": el tamaño no lo explica.
    editorReply = REPEAT;
    const big = await handleChange("Agrega una sección nueva de testimonios en la portada");
    assert.equal(big.status, "model_loop", JSON.stringify(big));
    editorReply = LENGTH;
    await assert.rejects(handleChange("En la portada cambia el texto \"Soluciones para tu negocio.\" por \"Hola\""), /no cabe completo en su respuesta/);
    console.log("✓ (c) página grande: repetición -> model_loop; cortada dos veces por longitud -> sigue el error de que no cabe");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
