// Una reparación que toca un archivo distinto al del primer intento
// debe aplicarse sobre el sitio original, sin restos del intento anterior.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

// Esta prueba cubre reparaciones entre archivos CSS/HTML, fuera del modo "solo editar".
process.env.AGENT_EDIT_ONLY = "0";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "repair-file-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });

const originalHTML = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title><link rel="stylesheet" href="css/styles.css"></head>
<body><main><h1>Encabezado original</h1></main></body>
</html>`;
const modifiedHTML = originalHTML.replace("Encabezado original", "Encabezado reparado");
const originalCSS = "h1 { color: black; }\n";
const wrongCSS = "h1 { color: red; }\n";

fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);
fs.writeFileSync(path.join(siteDir, "css/styles.css"), originalCSS);

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.AGENT_PORT = "0";
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

let verifications = 0;

function reply(data) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ message: { content: JSON.stringify(data) } }),
    text: async () => ""
  };
}

global.fetch = async (_url, options) => {
  const prompt = JSON.parse(options.body).messages[0].content;

  // Primer intento: cambia solo el CSS (el archivo equivocado).
  if (prompt.includes("agente de mantenimiento web")) {
    return reply({ explanation: "Intento 1", changes: [{ file: "css/styles.css", edits: [{ find: "color: black", replace: "color: red" }] }] });
  }
  // Reparación: cambia solo el HTML y deja el CSS original.
  if (prompt.includes("Corrige una propuesta de cambios web")) {
    return reply({ explanation: "Reparado", changes: [{ file: "index.html", edits: [{ find: "Encabezado original", replace: "Encabezado reparado" }] }] });
  }
  if (prompt.includes("revisor independiente de cambios web")) {
    return reply({ approved: true, issues: [], review: "ok" });
  }
  // La primera verificación rechaza; la segunda aprueba.
  if (prompt.includes("verificador independiente de modificaciones web")) {
    verifications++;
    return reply(verifications === 1
      ? { approved: false, issues: ["Se cambió el CSS en vez del encabezado."], review: "no" }
      : { approved: true, issues: [], review: "ok", verifiedTasks: ["Encabezado"], unverifiedTasks: [] });
  }
  throw new Error("Solicitud no reconocida: " + prompt.slice(0, 80));
};

const { handleChange } = require("../agente/server");

(async () => {
  try {
    const result = await handleChange("Cambia el encabezado");

    assert.equal(result.success, true, "La reparación debió aprobarse.");
    assert.equal(result.attempts, 2);
    assert.deepEqual(result.modifiedFiles, ["index.html"]);
    assert.equal(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), modifiedHTML);
    assert.equal(
      fs.readFileSync(path.join(siteDir, "css/styles.css"), "utf8"),
      originalCSS,
      "El CSS del primer intento debió revertirse."
    );

    console.log("✓ La reparación se aplicó sobre el sitio original.");
    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
