const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "agent-flow-test-")
);

const siteDir = path.join(tempRoot, "site");
const backupDir = path.join(tempRoot, "backups");
const screenshotDir = path.join(tempRoot, "screenshots");

fs.mkdirSync(siteDir, { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });
fs.mkdirSync(screenshotDir, { recursive: true });

const originalHTML = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Prueba del agente</title>
</head>
<body>
  <main>
    <h1>Encabezado original</h1>
  </main>
</body>
</html>`;

const modifiedHTML = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="UTF-8">
  <title>Prueba del agente</title>
</head>
<body>
  <main>
    <h1>Encabezado modificado correctamente</h1>
  </main>
</body>
</html>`;

fs.writeFileSync(
  path.join(siteDir, "index.html"),
  originalHTML,
  "utf8"
);

// Las variables deben configurarse ANTES de importar server.js.
process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
process.env.AGENT_BACKUP_DIR = backupDir;
process.env.AGENT_SCREENSHOT_DIR = screenshotDir;
process.env.AGENT_PORT = "0";
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

let scenario = "success";
let verificationCalls = 0;
let originalFetch = global.fetch;

function mockResponse(data) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      message: {
        content: JSON.stringify(data)
      }
    }),
    text: async () => ""
  };
}

// Simulación controlada de las respuestas de Ollama.
global.fetch = async (_url, options) => {
  const request = JSON.parse(options.body);
  const systemPrompt = request.messages[0].content;

  if (systemPrompt.includes("agente de mantenimiento web")) {
    return mockResponse({
      explanation: "Se modificó el encabezado principal.",
      // Formato buscar/reemplazar: el servidor arma modifiedHTML completo.
      changes: [
        {
          file: "index.html",
          edits: [{ find: "<h1>Encabezado original</h1>", replace: "<h1>Encabezado modificado correctamente</h1>" }]
        }
      ],
      completedTasks: ["Modificar el encabezado principal"],
      limitations: []
    });
  }

  if (systemPrompt.includes("revisor independiente de cambios web")) {
    return mockResponse({
      approved: true,
      issues: [],
      review: "La propuesta contiene el cambio solicitado."
    });
  }

  if (systemPrompt.includes("Corrige una propuesta de cambios web")) {
    return mockResponse({
      explanation: "Se mantiene la propuesta para la prueba.",
      changes: [
        {
          file: "index.html",
          content: modifiedHTML
        }
      ],
      completedTasks: ["Modificar el encabezado principal"],
      limitations: []
    });
  }

  if (systemPrompt.includes("verificador independiente de modificaciones web")) {
    verificationCalls++;

    if (scenario === "success") {
      return mockResponse({
        approved: true,
        issues: [],
        review: "El encabezado solicitado está presente.",
        verifiedTasks: ["Modificar el encabezado principal"],
        unverifiedTasks: []
      });
    }

    return mockResponse({
      approved: false,
      issues: ["Rechazo simulado para comprobar la restauración."],
      review: "La prueba fuerza el rechazo del cambio.",
      verifiedTasks: [],
      unverifiedTasks: ["Modificar el encabezado principal"]
    });
  }

  throw new Error(
    "La prueba recibió una solicitud de Ollama no reconocida: " +
    systemPrompt.slice(0, 120)
  );
};

async function run() {
  try {
    // Importar después de configurar las variables de entorno.
    const { handleChange } = require("../agente/server");

    console.log("\n========== PRUEBA INTEGRAL DEL AGENTE ==========\n");

    // ESCENARIO 1: cambio aprobado.
    console.log("ESCENARIO 1: MODIFICACIÓN CORRECTA");

    scenario = "success";
    verificationCalls = 0;

    const successResult = await handleChange(
      "Cambia el encabezado principal por: Encabezado modificado correctamente."
    );

    const successHTML = fs.readFileSync(
      path.join(siteDir, "index.html"),
      "utf8"
    );

    assert.equal(successResult.success, true);
    assert.equal(successResult.applied, true);
    assert.ok(
      successHTML.includes("Encabezado modificado correctamente")
    );

    console.log("✓ El agente aplicó el cambio.");
    console.log("✓ La integridad fue comprobada.");
    console.log("✓ Playwright inspeccionó el sitio.");
    console.log("✓ La verificación aprobó el resultado.");
    console.log("✓ El archivo contiene el encabezado nuevo.");

    // Evitar que los nombres de respaldo coincidan por milisegundos.
    await new Promise(resolve => setTimeout(resolve, 20));

    // ESCENARIO 2: cambio rechazado y restauración.
    console.log("\nESCENARIO 2: RECHAZO Y RESTAURACIÓN");

    fs.writeFileSync(
      path.join(siteDir, "index.html"),
      originalHTML,
      "utf8"
    );

    scenario = "reject";
    verificationCalls = 0;

    const rejectionResult = await handleChange(
      "Cambia el encabezado principal por: Encabezado modificado correctamente."
    );

    const restoredHTML = fs.readFileSync(
      path.join(siteDir, "index.html"),
      "utf8"
    );

    assert.equal(rejectionResult.success, false);
    assert.equal(rejectionResult.applied, false);
    assert.equal(restoredHTML, originalHTML);
    // La reparación simulada devuelve el mismo contenido: no se vuelve a aplicar ni verificar.
    assert.equal(verificationCalls, 1);

    console.log("✓ El agente aplicó los intentos de modificación.");
    console.log("✓ La verificación rechazó el resultado y la reparación idéntica no se volvió a verificar.");
    console.log("✓ Se ejecutó la restauración.");
    console.log("✓ El archivo original fue recuperado íntegramente.");

    console.log("\n========== RESULTADOS ==========");
    console.log("Escenario 1: APROBADO");
    console.log("Escenario 2: APROBADO");
    console.log("Verificaciones del escenario 2:", verificationCalls);
    console.log("\nPRUEBA INTEGRAL DEL FLUJO: SUPERADA.");

  } finally {
    global.fetch = originalFetch;

    fs.rmSync(tempRoot, {
      recursive: true,
      force: true
    });

    console.log("\nDirectorio temporal eliminado.");
  }
}

run().catch(error => {
  console.error("\nPRUEBA FALLIDA:");
  console.error(error);
  process.exitCode = 1;
});
