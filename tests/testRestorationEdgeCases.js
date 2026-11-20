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

  // CASO 1: un cambio que falla en un sitio con un enlace a una carpeta compartida y un .oculto.js.
  console.log("CASO 1: ENLACE A CARPETA Y ARCHIVO OCULTO");

  const linkedEnvironment = createEnvironment("linked");
  const sharedDir = path.join(tempRoot, "compartida");
  const sharedFile = path.join(sharedDir, "comun.js");
  const linkPath = path.join(linkedEnvironment.siteDir, "compartida");
  const hiddenFile = path.join(linkedEnvironment.siteDir, ".oculto.js");

  fs.mkdirSync(sharedDir);
  fs.writeFileSync(sharedFile, "console.log('compartido');");
  fs.symlinkSync(sharedDir, linkPath);
  fs.writeFileSync(hiddenFile, "console.log('oculto');");

  // El cambio que falla: edita el HTML y deja un JS nuevo que la restauración debe quitar.
  fs.writeFileSync(path.join(linkedEnvironment.siteDir, "index.html"), "<h1>Roto</h1>");
  fs.writeFileSync(path.join(linkedEnvironment.siteDir, "nuevo.js"), "roto()");

  const linkedResult = restore(linkedEnvironment);

  assert.equal(linkedResult.success, true);
  assert.equal(
    fs.readFileSync(path.join(linkedEnvironment.siteDir, "index.html"), "utf8"),
    originalFiles["index.html"]
  );
  assert.equal(fs.existsSync(path.join(linkedEnvironment.siteDir, "nuevo.js")), false);
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(linkPath), sharedDir);
  assert.equal(fs.readFileSync(sharedFile, "utf8"), "console.log('compartido');");
  assert.equal(fs.readFileSync(hiddenFile, "utf8"), "console.log('oculto');");

  console.log("La restauración terminó; el enlace, su destino y el archivo oculto siguen intactos.");

  // CASO 2: un enlace en la ruta de un archivo original sigue siendo error (copiar escribiría fuera).
  console.log("\nCASO 2: ENLACE EN LA RUTA DE UN ARCHIVO ORIGINAL");

  const pathEnvironment = createEnvironment("link-in-path");
  const outsideCss = path.join(tempRoot, "css-externo");
  const cssDir = path.join(pathEnvironment.siteDir, "css");

  fs.mkdirSync(outsideCss);
  fs.writeFileSync(path.join(outsideCss, "styles.css"), "AJENO");
  fs.rmSync(cssDir, { recursive: true });
  fs.symlinkSync(outsideCss, cssDir);
  const leftover = path.join(pathEnvironment.siteDir, "nuevo.js");
  fs.writeFileSync(leftover, "roto()");

  assert.throws(() => restore(pathEnvironment), /enlace simbólico inesperado en la ruta de css\/styles\.css/);
  assert.equal(fs.readFileSync(path.join(outsideCss, "styles.css"), "utf8"), "AJENO");
  assert.equal(fs.existsSync(leftover), true, "el rechazo debe llegar antes de limpiar el sitio");

  console.log("Restauración rechazada sin escribir en el destino del enlace.");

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
