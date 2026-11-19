// Sitio sin git: sin AGENT_DIRECT_MODE=1 el cambio se rechaza; con él se publica directo.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "direct-mode-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(siteDir);
const html = heading => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>${heading}</h1></main></body>
</html>`;
fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));

process.env.AGENT_SITE_DIR = siteDir;
delete process.env.AGENT_DIRECT_MODE;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_PREVIEW_DIR = path.join(tempRoot, "previews");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
const reply = data => ({
  ok: true,
  status: 200,
  json: async () => ({ message: { content: JSON.stringify(data) } }),
  text: async () => ""
});
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const prompt = JSON.parse(options.body).messages[0].content;
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    return reply({ explanation: "ok", changes: [{ file: "index.html", content: html("Nuevo") }], completedTasks: ["h1"], limitations: [] });
  }
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) {
    return reply({ approved: true, issues: [], review: "ok", verifiedTasks: ["h1"], unverifiedTasks: [] });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const { server } = require("../agente/server");
const readHTML = () => fs.readFileSync(path.join(siteDir, "index.html"), "utf8");

(async () => {
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const post = async () => {
      const response = await originalFetch(`http://127.0.0.1:${server.address().port}/api/change`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: "Cambia el h1 a Nuevo" })
      });
      return { status: response.status, json: await response.json() };
    };

    const refused = await post();
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, "El sitio necesita un repo git para vista previa y aprobación");
    assert.equal(readHTML(), html("Original"), "sin modo directo no se toca el sitio");
    console.log("✓ Sin git y sin AGENT_DIRECT_MODE el cambio da 409.");

    process.env.AGENT_DIRECT_MODE = "1";
    const direct = await post();
    assert.equal(direct.status, 200, JSON.stringify(direct.json));
    assert.equal(direct.json.direct, true);
    assert.equal(direct.json.applied, true);
    assert.equal(readHTML(), html("Nuevo"));
    console.log("✓ Con AGENT_DIRECT_MODE=1 se publica directo y trae direct: true.");
    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    global.fetch = originalFetch;
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
