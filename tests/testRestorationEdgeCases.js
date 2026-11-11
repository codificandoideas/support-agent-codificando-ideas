const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const {
  restoreOriginalFiles
} = require("../agente/restoration");

const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "agent-restoration-edge-")
);

const originalFiles = {
  "index.html": "<h1>Original</h1>",
  "css/styles.css": "body { color: black; }"
};

function collectSiteFiles(dir, prefix = "") {
  const output = [];

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true
  })) {
    if (entry.name.startsWith(".")) continue;

    const absolute = path.join(dir, entry.name);
    const relative = path.posix.join(prefix, entry.name);
    const stat = fs.lstatSync(absolute);

    if (stat.isSymbolicLink()) continue;

    if (stat.isDirectory()) {
      if (["assets", "node_modules", "dist", "build", ".git"].includes(entry.name)) {
        continue;
      }

      output.push(...collectSiteFiles(absolute, relative));
      continue;
    }

    if (
      stat.isFile() &&
      [".html", ".css", ".js"].includes(
        path.extname(entry.name).toLowerCase()
      )
    ) {
      output.push(relative);
    }
  }

  return output.sort();
}

function createEnvironment(name) {
  const root = path.join(tempRoot, name);
  const siteDir = path.join(root, "site");
  const backupPath = path.join(root, "backup");

  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(backupPath, { recursive: true });

  for (const [file, content] of Object.entries(originalFiles)) {
    for (const directory of [siteDir, backupPath]) {
      const target = path.join(directory, file);

      fs.mkdirSync(path.dirname(target), {
        recursive: true
      });

      fs.writeFileSync(target, content, "utf8");
    }
  }

  return { siteDir, backupPath };
}

function restore(environment) {
  return restoreOriginalFiles({
    backupPath: environment.backupPath,
    originalFiles,
    siteDir: environment.siteDir,
    collectSiteFiles
  });
}

try {
  console.log("\n========== CASOS LÍMITE DE RESTAURACIÓN ==========\n");

  // CASO 1: archivo oculto inesperado.
  console.log("CASO 1: ARCHIVO OCULTO INESPERADO");

  const hiddenEnvironment = createEnvironment("hidden");

  const hiddenFile = path.join(
    hiddenEnvironment.siteDir,
    ".inesperado.js"
  );

  fs.writeFileSync(hiddenFile, "console.log('inesperado');");

  const hiddenResult = restore(hiddenEnvironment);

  assert.equal(hiddenResult.success, true);
  assert.equal(fs.existsSync(hiddenFile), false);

  console.log("Resultado: el archivo oculto fue eliminado correctamente.");
  console.log("RIESGO CORREGIDO: archivo oculto inesperado eliminado.");

  // CASO 2: enlace simbólico inesperado.
  console.log("\nCASO 2: ENLACE SIMBÓLICO INESPERADO");

  const symlinkEnvironment = createEnvironment("symlink");

  const externalFile = path.join(
    tempRoot,
    "archivo-externo.js"
  );

  const symlinkFile = path.join(
    symlinkEnvironment.siteDir,
    "inesperado.js"
  );

  fs.writeFileSync(externalFile, "contenido externo");
  fs.symlinkSync(externalFile, symlinkFile);

  let symlinkRejected = false;

  try {
    restore(symlinkEnvironment);
  } catch (error) {
    symlinkRejected = true;
    console.log("Restauración rechazada:", error.message);
  }

  assert.equal(symlinkRejected, true);
  assert.equal(fs.existsSync(symlinkFile), true);

  console.log("RIESGO REPRODUCIDO: el enlace impide la restauración.");

  // CASO 3: archivo temporal abandonado por el agente.
  console.log("\nCASO 3: ARCHIVO TEMPORAL ABANDONADO");

  const temporaryEnvironment = createEnvironment("agent-temporary");

  const temporaryFile = path.join(
    temporaryEnvironment.siteDir,
    "index.html.agent-tmp"
  );

  fs.writeFileSync(temporaryFile, "CONTENIDO TEMPORAL");

  const temporaryResult = restore(temporaryEnvironment);

  assert.equal(temporaryResult.success, true);
  assert.equal(fs.existsSync(temporaryFile), false);

  assert.equal(
    fs.readFileSync(
      path.join(temporaryEnvironment.siteDir, "index.html"),
      "utf8"
    ),
    originalFiles["index.html"]
  );

  console.log("RIESGO CORREGIDO: archivo temporal eliminado.");
  console.log("HTML original recuperado correctamente.");

  console.log("\nRESULTADO: LOS TRES COMPORTAMIENTOS FUERON COMPROBADOS.");

} finally {
  fs.rmSync(tempRoot, {
    recursive: true,
    force: true
  });

  console.log("\nDirectorio temporal eliminado.");
}
