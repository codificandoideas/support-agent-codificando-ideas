const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const { waitChange } = require("./changeResult");

const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "concurrency-test-")
);

const siteDir = path.join(tempRoot, "site");
const backupDir = path.join(tempRoot, "backups");
const screenshotDir = path.join(tempRoot, "screenshots");

fs.mkdirSync(siteDir, { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });
fs.mkdirSync(screenshotDir, { recursive: true });

const originalHTML = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>Encabezado original</h1></main></body>
</html>`;

const modifiedHTML = `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>Encabezado modificado</h1></main></body>
</html>`;

fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
process.env.AGENT_BACKUP_DIR = backupDir;
process.env.AGENT_SCREENSHOT_DIR = screenshotDir;
process.env.AGENT_PREVIEW_DIR = path.join(tempRoot, "previews"); // si no, escribe en el previews/estado.json real
process.env.AGENT_PORT = "0";
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;

let ollamaCalls = 0;
let pauseNextRequest = false;
let notifyStarted;
let releaseRequest;
let startedPromise;
let requestGate;

function prepareGate() {
  startedPromise = new Promise(resolve => {
    notifyStarted = resolve;
  });

  requestGate = new Promise(resolve => {
    releaseRequest = resolve;
  });

  pauseNextRequest = true;
}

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

global.fetch = async (url, options) => {
  // Las consultas de estado (GET /api/change/<id>) van al servidor de verdad, no al mock de Ollama.
  if (!String(url).startsWith(process.env.OLLAMA_URL)) return originalFetch(url, options);
  ollamaCalls++;

  if (pauseNextRequest) {
    pauseNextRequest = false;
    notifyStarted();
    await requestGate;
  }

  const request = JSON.parse(options.body);
  const systemPrompt = request.messages[0].content;

  if (systemPrompt.includes("agente de mantenimiento web")) {
    return mockResponse({
      explanation: "Cambio de prueba.",
      changes: [{
        file: "index.html",
        content: modifiedHTML
      }],
      completedTasks: ["Modificar encabezado"],
      limitations: []
    });
  }

  if (systemPrompt.includes("revisor independiente de cambios web")) {
    return mockResponse({
      approved: true,
      issues: [],
      review: "Propuesta aprobada."
    });
  }

  if (systemPrompt.includes("Corrige una propuesta de cambios web")) {
    return mockResponse({
      explanation: "Propuesta conservada.",
      changes: [{
        file: "index.html",
        content: modifiedHTML
      }],
      completedTasks: ["Modificar encabezado"],
      limitations: []
    });
  }

  if (systemPrompt.includes("verificador independiente de modificaciones web")) {
    return mockResponse({
      approved: true,
      issues: [],
      review: "Cambio verificado.",
      verifiedTasks: ["Modificar encabezado"],
      unverifiedTasks: []
    });
  }

  if (systemPrompt.includes("Eres un verificador de solicitudes de mantenimiento web")) {
    return mockResponse({
      approved: false,
      issues: ["La solicitud todavía requiere una modificación."],
      review: "El cambio solicitado aún no está aplicado.",
      verifiedTasks: [],
      unverifiedTasks: ["Modificar el encabezado"]
    });
  }

  throw new Error(
    "Solicitud de Ollama no reconocida: " + systemPrompt.slice(0, 120)
  );
};

function postChange(port, instruction) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ instruction });

    const req = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/change",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body)
      }
    }, res => {
      let responseBody = "";

      res.on("data", chunk => {
        responseBody += chunk;
      });

      res.on("end", () => {
        try {
          resolve({
            status: res.statusCode,
            body: JSON.parse(responseBody)
          });
        } catch (error) {
          reject(error);
        }
      });
    });

    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function main() {
  let server;

  try {
    const imported = require("../agente/server");
    const handleChange = imported.handleChange;
    server = imported.server;

    console.log("\n========== PRUEBA DE CONCURRENCIA ==========\n");

    // PRUEBA 1: dos llamadas directas.
    console.log("ESCENARIO 1: DOS LLAMADAS DIRECTAS");

    prepareGate();

    const firstCall = handleChange(
      "Cambia el encabezado principal."
    );

    await startedPromise;

    const callsBeforeSecond = ollamaCalls;

    await assert.rejects(
      handleChange("Este segundo cambio no debe ejecutarse."),
      error => error.code === "CHANGE_IN_PROGRESS"
    );

    assert.equal(
      ollamaCalls,
      callsBeforeSecond,
      "La segunda llamada llegó inesperadamente a Ollama."
    );

    console.log("✓ La primera llamada quedó en ejecución.");
    console.log("✓ La segunda fue rechazada con CHANGE_IN_PROGRESS.");
    console.log("✓ La segunda no generó otra solicitud a Ollama.");

    releaseRequest();

    const firstResult = await firstCall;

    assert.equal(firstResult.success, true);
    assert.equal(firstResult.applied, true);

    console.log("✓ La primera llamada terminó correctamente.");

    // PRUEBA 2: dos peticiones HTTP.
    console.log("\nESCENARIO 2: DOS PETICIONES HTTP");

    fs.writeFileSync(path.join(siteDir, "index.html"), originalHTML);

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    const port = server.address().port;

    prepareGate();

    // La primera responde 202 al instante; su flujo queda en segundo plano, detenido en la primera llamada a Ollama.
    const firstHttp = await postChange(
      port,
      "Cambia el encabezado principal."
    );

    assert.equal(firstHttp.status, 202);

    await startedPromise;

    const callsBeforeSecondHttp = ollamaCalls;

    const secondHttp = await postChange(
      port,
      "Este segundo cambio no debe ejecutarse."
    );

    assert.equal(secondHttp.status, 409);
    assert.equal(secondHttp.body.code, "CHANGE_IN_PROGRESS");
    assert.equal(secondHttp.body.success, false);

    assert.equal(
      ollamaCalls,
      callsBeforeSecondHttp,
      "La segunda petición HTTP llegó inesperadamente a Ollama."
    );

    console.log("✓ La primera petición HTTP quedó en ejecución.");
    console.log("✓ La segunda recibió HTTP 409.");
    console.log("✓ La segunda no llegó a Ollama.");

    releaseRequest();

    // Esperar a que termine el flujo en segundo plano antes de restaurar fetch y cerrar el servidor.
    const firstHttpResult = await waitChange(`http://127.0.0.1:${port}`, firstHttp.body.id);

    assert.equal(firstHttpResult.status, 200);
    assert.equal(firstHttpResult.body.success, true);
    assert.equal(firstHttpResult.body.applied, true);

    console.log("✓ La primera petición HTTP terminó correctamente.");

    // PRUEBA 3: comprobar que el candado se libera.
    console.log("\nESCENARIO 3: LIBERACIÓN DEL CANDADO");

    // Restablecer el entorno para que exista un cambio real.
    fs.writeFileSync(
      path.join(siteDir, "index.html"),
      originalHTML
    );

    const nextAccepted = await postChange(
      port,
      "Realiza un nuevo cambio después del anterior."
    );

    assert.equal(nextAccepted.status, 202);

    const nextResult = await waitChange(`http://127.0.0.1:${port}`, nextAccepted.body.id);

    assert.equal(nextResult.status, 200);
    assert.equal(nextResult.body.success, true);

    console.log("✓ Una nueva petición fue aceptada.");
    console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");

  } finally {
    global.fetch = originalFetch;

    if (server?.listening) {
      await new Promise(resolve => server.close(resolve));
    }

    fs.rmSync(tempRoot, {
      recursive: true,
      force: true
    });

    console.log("\nDirectorio temporal eliminado.");
  }
}

main().catch(error => {
  console.error("\nPRUEBA FALLIDA:");
  console.error(error);
  process.exitCode = 1;
});
