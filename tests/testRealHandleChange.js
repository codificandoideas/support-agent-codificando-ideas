const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const http = require("node:http");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const SOURCE_SITE = path.join(__dirname, "fixtures", "sitio");

let activeScenario = "approved";
let proposedHtml = "";
const mockCounts = {
  plan: 0,
  review: 0,
  repair: 0,
  verification: 0
};

// Directorio temporal donde se provocará el fallo de restauración.
let failureSiteDir = null;

function collectManagedFiles(dir, prefix = "") {
  const result = {};

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;

    const absolute = path.join(dir, entry.name);
    const relative = path.posix.join(prefix, entry.name);

    if (entry.isDirectory()) {
      if (["assets", "node_modules", "dist", "build", ".git"].includes(entry.name)) {
        continue;
      }

      Object.assign(result, collectManagedFiles(absolute, relative));
    } else if (
      entry.isFile() &&
      [".html", ".css", ".js"].includes(path.extname(entry.name).toLowerCase())
    ) {
      result[relative] = fs.readFileSync(absolute, "utf8");
    }
  }

  return result;
}

function createMockResponse(payload) {
  return {
    message: {
      content: JSON.stringify(payload)
    }
  };
}

function mockOllama(req, res) {
  let body = "";

  req.on("data", chunk => {
    body += chunk;
  });

  req.on("end", () => {
    try {
      const data = JSON.parse(body);
      const system = data.messages?.[0]?.content || "";

      let payload;

      if (system.includes("Eres un agente de mantenimiento web")) {
        mockCounts.plan++;

        payload = {
          explanation: "Cambio controlado para la prueba integral.",
          changes: [
            {
              file: "index.html",
              content: proposedHtml
            }
          ],
          completedTasks: ["Cambiar el encabezado principal."],
          limitations: []
        };

      } else if (system.includes("Eres un revisor independiente")) {
        mockCounts.review++;

        payload = {
          approved: true,
          issues: [],
          review: "La propuesta cumple la solicitud."
        };

      } else if (system.includes("Corrige una propuesta de cambios web")) {
        mockCounts.repair++;

        payload = {
          explanation: "Se conserva la propuesta para probar la restauración.",
          changes: [
            {
              file: "index.html",
              content: proposedHtml
            }
          ],
          completedTasks: ["Cambiar el encabezado principal."],
          limitations: []
        };

      } else if (system.includes("Eres un verificador independiente")) {
        mockCounts.verification++;

        if (
          activeScenario === "restore-failure" &&
          mockCounts.verification === 3 // la única verificación del escenario C (A y B suman 2)
        ) {
          // js/ pasa a ser un enlace a una carpeta externa: restaurar js/main.js escribiría fuera del sitio.
          const externalDir = path.join(
            path.dirname(failureSiteDir),
            "external-js"
          );

          const symlinkFile = path.join(failureSiteDir, "js");

          fs.renameSync(symlinkFile, externalDir);
          fs.symlinkSync(externalDir, symlinkFile);

          console.log(
            "ENLACE SIMBÓLICO DE PRUEBA CREADO:",
            symlinkFile
          );
        }

        const approved = activeScenario === "approved";

        payload = {
          approved,
          issues: approved ? [] : ["Rechazo controlado para probar la restauración."],
          review: approved
            ? "Cambio aprobado por el verificador simulado."
            : "Cambio rechazado por el verificador simulado.",
          verifiedTasks: approved ? ["Encabezado actualizado."] : [],
          unverifiedTasks: approved ? [] : ["No se aprobó el encabezado."]
        };

      } else {
        throw new Error("Solicitud de Ollama no reconocida.");
      }

      res.writeHead(200, {
        "Content-Type": "application/json"
      });

      res.end(JSON.stringify(createMockResponse(payload)));

    } catch (error) {
      res.writeHead(500, {
        "Content-Type": "application/json"
      });

      res.end(JSON.stringify({
        error: error.message
      }));
    }
  });
}

function resetSite(siteDir) {
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.cpSync(SOURCE_SITE, siteDir, { recursive: true });
}

async function main() {
  const tempRoot = fs.mkdtempSync(
    path.join(__dirname, "real-flow.")
  );

  const siteDir = path.join(tempRoot, "sitio");
  const backupDir = path.join(tempRoot, "backups");
  const screenshotDir = path.join(tempRoot, "screenshots");

  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(screenshotDir, { recursive: true });
  fs.cpSync(SOURCE_SITE, siteDir, { recursive: true });

  const originalFiles = collectManagedFiles(siteDir);

  assert.ok(originalFiles["index.html"], "Falta index.html.");
  assert.equal(
    Object.keys(originalFiles).length,
    3,
    "El sitio de prueba no contiene los tres archivos esperados."
  );

  const originalHtml = originalFiles["index.html"];
  const oldHeading = "<h1>Agente V3.3 funcionando correctamente</h1>";
  const newHeading = "<h1>Prueba integral V3.3 aprobada.</h1>";

  assert.ok(originalHtml.includes(oldHeading), "No se encontró el encabezado original.");

  proposedHtml = originalHtml.replace(oldHeading, newHeading);

  assert.notEqual(proposedHtml, originalHtml);

  const mockServer = http.createServer(mockOllama);

  await new Promise((resolve, reject) => {
    mockServer.once("error", reject);
    mockServer.listen(0, "127.0.0.1", resolve);
  });

  const port = mockServer.address().port;

  process.env.AGENT_SITE_DIR = siteDir;
  process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
  process.env.AGENT_BACKUP_DIR = backupDir;
  process.env.AGENT_SCREENSHOT_DIR = screenshotDir;
  process.env.OLLAMA_URL = `http://127.0.0.1:${port}/api/chat`;

  try {
    const { handleChange, server } = require("../agente/server");

    assert.equal(typeof handleChange, "function");
    assert.equal(server.listening, false);

    console.log("\nENTORNO AISLADO:", tempRoot);

    // ESCENARIO A: CAMBIO APROBADO
    console.log("\n========== ESCENARIO A: CAMBIO APROBADO ==========");

    activeScenario = "approved";

    const approvedResult = await handleChange(
      "Cambia el encabezado principal por: Prueba integral V3.3 aprobada."
    );

    console.log("Resultado:", approvedResult);

    assert.equal(approvedResult.success, true);
    assert.equal(approvedResult.applied, true);

    const afterApproved = fs.readFileSync(
      path.join(siteDir, "index.html"),
      "utf8"
    );

    assert.ok(afterApproved.includes(newHeading));
    assert.ok(fs.existsSync(path.resolve(PROJECT_ROOT, approvedResult.backup)));

    console.log("ESCENARIO A: SUPERADO");

    // Separar los respaldos generados por timestamp.
    await new Promise(resolve => setTimeout(resolve, 1100));

    // ESCENARIO B: RECHAZO Y RESTAURACIÓN
    console.log("\n========== ESCENARIO B: RECHAZO Y RESTAURACIÓN ==========");

    resetSite(siteDir);

    const beforeRejected = collectManagedFiles(siteDir);

    assert.deepEqual(beforeRejected, originalFiles);

    activeScenario = "rejected";

    const rejectedResult = await handleChange(
      "Cambia el encabezado principal por: Prueba integral V3.3 aprobada.",
      [{ buffer: Buffer.from("imagen de prueba"), ext: "png" }]
    );

    console.log("Resultado:", rejectedResult);

    assert.equal(rejectedResult.success, false);
    assert.equal(rejectedResult.applied, false);

    const afterRejected = collectManagedFiles(siteDir);

    assert.deepEqual(
      afterRejected,
      beforeRejected,
      "La restauración no recuperó exactamente los archivos originales."
    );

    assert.ok(fs.existsSync(path.resolve(PROJECT_ROOT, rejectedResult.backup)));

    const uploadsDir = path.join(siteDir, "assets", "uploads");
    assert.equal(fs.existsSync(uploadsDir), false, "La imagen subida y su carpeta deben borrarse si el cambio no se aplica.");

    assert.equal(mockCounts.verification, 2);
    // Una verificación del escenario A y una del B: sus dos reparaciones repiten el mismo contenido y no se vuelven a verificar.
    assert.equal(mockCounts.repair, 2);

    console.log("ESCENARIO B: SUPERADO");

    // ESCENARIO C: LA PROPIA RESTAURACIÓN FALLA.
    console.log(
      "\\n========== ESCENARIO C: FALLO DE RESTAURACIÓN =========="
    );

    await new Promise(resolve => setTimeout(resolve, 1100));

    resetSite(siteDir);

    failureSiteDir = siteDir;
    activeScenario = "restore-failure";

    const unexpectedSymlink = path.join(siteDir, "js");

    let restorationError = null;

    try {
      await handleChange(
        "Cambia el encabezado principal por: Prueba integral V3.3 aprobada."
      );
    } catch (error) {
      restorationError = error;
      console.log("Error comunicado por el agente:", error.message);
    }

    assert.ok(
      restorationError,
      "El agente no comunicó el fallo de restauración."
    );

    assert.ok(
      restorationError.message.includes(
        "la restauración no pudo completarse"
      ),
      "El mensaje no identifica el fallo de restauración."
    );

    assert.ok(
      restorationError.message.includes(
        "enlace simbólico inesperado"
      ),
      "No se comunicó la causa del rechazo."
    );

    assert.ok(
      fs.lstatSync(unexpectedSymlink).isSymbolicLink(),
      "El enlace simbólico de prueba desapareció inesperadamente."
    );

    // El agente no debe afirmar que restauró el sitio.
    // El cambio permanece en el entorno temporal y el respaldo debe conservarse.
    const failedBackupMatch = restorationError.message.match(
      /Revisa el respaldo en (.+)$/
    );

    assert.ok(
      failedBackupMatch,
      "El mensaje no proporciona la ubicación del respaldo."
    );

    const failedBackupPath = failedBackupMatch[1];

    assert.ok(
      fs.existsSync(path.join(failedBackupPath, "index.html")),
      "El respaldo no está disponible después del fallo."
    );

    const siteAfterFailure = fs.readFileSync(
      path.join(siteDir, "index.html"),
      "utf8"
    );

    assert.ok(
      siteAfterFailure.includes(newHeading),
      "El escenario no llegó a dejar el cambio aplicado antes del fallo."
    );

    assert.equal(mockCounts.verification, 3);
    assert.equal(mockCounts.repair, 4);

    console.log("ESCENARIO C: SUPERADO");
    console.log("El agente reconoció que no pudo restaurar.");
    console.log("El enlace simbólico fue rechazado.");
    console.log("El respaldo permanece disponible.");

    // COMPROBAR QUE EL SITIO REAL NO CAMBIÓ
    console.log("\n========== COMPROBACIÓN DEL SITIO ORIGINAL ==========");

    const currentOriginalFiles = collectManagedFiles(SOURCE_SITE);

    assert.deepEqual(
      currentOriginalFiles,
      originalFiles,
      "El sitio original fue modificado."
    );

    console.log("Sitio original: INTACTO");

    console.log("\n========== RESUMEN ==========");
    console.log("Propuestas:", mockCounts.plan);
    console.log("Revisiones:", mockCounts.review);
    console.log("Reparaciones:", mockCounts.repair);
    console.log("Verificaciones:", mockCounts.verification);
    console.log("\nPRUEBA INTEGRAL: SUPERADA");

  } finally {
    await new Promise(resolve => mockServer.close(resolve));

    // Eliminar únicamente el entorno temporal de esta ejecución.
    fs.rmSync(tempRoot, {
      recursive: true,
      force: true
    });
  }
}

main().catch(error => {
  console.error("\nPRUEBA INTEGRAL FALLIDA:");
  console.error(error);
  process.exitCode = 1;
});
