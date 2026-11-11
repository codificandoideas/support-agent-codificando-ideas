const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const {
  restoreOriginalFiles: restoreFiles
} = require("../agente/restoration");

const root = fs.mkdtempSync(
  path.join(os.tmpdir(), "agent-integrated-restoration-")
);

const siteDir = path.join(root, "sitio");
const backupPath = path.join(root, "backup");

const originalFiles = {
  "index.html": "<h1>Original</h1>",
  "css/styles.css": "body { color: black; }",
  "js/main.js": "console.log('original');"
};

const preservedDirectories = [
  "assets",
  "node_modules",
  "dist",
  "build",
  ".git"
];

function writeFile(directory, relative, content) {
  const target = path.join(directory, relative);

  fs.mkdirSync(path.dirname(target), {
    recursive: true
  });

  fs.writeFileSync(target, content, "utf8");
}

// Mismo criterio de archivos administrados que server.js.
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
      if (preservedDirectories.includes(entry.name)) continue;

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

// Preparar sitio temporal y respaldo.
for (const [file, content] of Object.entries(originalFiles)) {
  writeFile(siteDir, file, content);
  writeFile(backupPath, file, content);
}

// Simular el adaptador de server.js con directorios temporales.
// No se importa server.js porque eso iniciaría el servidor real.
function restoreOriginalFiles(backup, originals) {
  return restoreFiles({
    backupPath: backup,
    originalFiles: originals,
    siteDir,
    collectSiteFiles
  });
}

try {
  console.log("========== PRUEBA INTEGRADA V3.3 ==========");

  // 1. Modificar los tres archivos.
  writeFile(siteDir, "index.html", "<h1>Modificado</h1>");
  writeFile(siteDir, "css/styles.css", "body { color: red; }");
  writeFile(siteDir, "js/main.js", "console.log('modificado');");

  console.log("1. Archivos originales modificados.");

  // 2. Crear un archivo inesperado.
  writeFile(siteDir, "js/inesperado.js", "console.log('extra');");

  console.log("2. Archivo inesperado creado.");

  // 3. Crear un recurso que debe conservarse.
  writeFile(siteDir, "assets/logo.png", "IMAGEN-DE-PRUEBA");

  console.log("3. Recurso protegido creado.");

  // 4. Ejecutar el adaptador.
  const result = restoreOriginalFiles(
    backupPath,
    originalFiles
  );

  console.log("4. Resultado:", result);

  if (!result.success || result.restoredFiles !== 3) {
    throw new Error("Resultado incorrecto de restauración.");
  }

  // 5. Verificar contenidos.
  for (const [file, content] of Object.entries(originalFiles)) {
    const actual = fs.readFileSync(
      path.join(siteDir, file),
      "utf8"
    );

    if (actual !== content) {
      throw new Error(`Contenido incorrecto: ${file}`);
    }
  }

  console.log("5. Los tres archivos originales fueron recuperados.");

  // 6. Verificar eliminación del archivo inesperado.
  if (fs.existsSync(path.join(siteDir, "js/inesperado.js"))) {
    throw new Error("El archivo inesperado no fue eliminado.");
  }

  console.log("6. Archivo inesperado eliminado.");

  // 7. Verificar conservación del recurso.
  if (
    fs.readFileSync(
      path.join(siteDir, "assets/logo.png"),
      "utf8"
    ) !== "IMAGEN-DE-PRUEBA"
  ) {
    throw new Error("El recurso protegido fue alterado.");
  }

  console.log("7. Recurso protegido conservado.");

  // 8. Verificar estructura administrada.
  const actualFiles = collectSiteFiles(siteDir);
  const expectedFiles = Object.keys(originalFiles).sort();

  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles)) {
    throw new Error("La estructura final no coincide.");
  }

  console.log("8. Estructura final verificada.");

  console.log("\nRESULTADO: PRUEBA INTEGRADA SUPERADA.");

} catch (error) {
  console.error("\nRESULTADO: PRUEBA FALLIDA.");
  console.error(error);
  process.exitCode = 1;

} finally {
  fs.rmSync(root, {
    recursive: true,
    force: true
  });

  console.log("Directorio temporal eliminado.");
}
