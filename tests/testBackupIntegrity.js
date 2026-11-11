const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");

const {
  restoreOriginalFiles
} = require("../agente/restoration");

const ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), "backup-integrity-v33-")
);

const ORIGINALS = {
  "index.html": "<h1>Original</h1>",
  "css/styles.css": "body { color: black; }",
  "js/main.js": "console.log('original');"
};

const PRESERVED = new Set([
  "assets",
  "node_modules",
  "dist",
  "build",
  ".git"
]);

let passed = 0;
let failed = 0;

function writeFile(root, relative, content) {
  const target = path.join(root, relative);

  fs.mkdirSync(path.dirname(target), {
    recursive: true
  });

  fs.writeFileSync(target, content, "utf8");
}

function collectSiteFiles(dir, prefix = "") {
  const output = [];

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true
  })) {
    const absolute = path.join(dir, entry.name);
    const relative = path.posix.join(prefix, entry.name);
    const stat = fs.lstatSync(absolute);

    if (stat.isSymbolicLink()) {
      throw new Error("Enlace simbólico inesperado.");
    }

    if (stat.isDirectory()) {
      if (PRESERVED.has(entry.name)) continue;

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

function fixture(name) {
  const root = path.join(ROOT, name);
  const siteDir = path.join(root, "sitio");
  const backupPath = path.join(root, "backup");

  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(backupPath, { recursive: true });

  for (const [file, content] of Object.entries(ORIGINALS)) {
    writeFile(siteDir, file, content);
    writeFile(backupPath, file, content);
  }

  return {
    root,
    siteDir,
    backupPath
  };
}

function restore(context) {
  return restoreOriginalFiles({
    backupPath: context.backupPath,
    originalFiles: ORIGINALS,
    siteDir: context.siteDir,
    collectSiteFiles
  });
}

function test(name, callback) {
  try {
    callback();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(error.stack || error.message);
  }
}

function assertOriginalSite(context) {
  for (const [file, content] of Object.entries(ORIGINALS)) {
    assert.equal(
      fs.readFileSync(path.join(context.siteDir, file), "utf8"),
      content,
      `El sitio cambió inesperadamente: ${file}`
    );
  }
}

console.log("\n========== INTEGRIDAD DE RESPALDOS V3.3 ==========\n");

// A. Respaldo válido.
test("A. Restaurar desde un respaldo completo y válido", () => {
  const f = fixture("valid");

  writeFile(f.siteDir, "index.html", "MODIFICADO");
  writeFile(f.siteDir, "css/styles.css", "CSS MODIFICADO");

  const result = restore(f);

  assert.equal(result.success, true);
  assert.equal(result.restoredFiles, 3);

  assertOriginalSite(f);
});

// B. Archivo faltante.
test("B. Rechazar respaldo al que le falta un archivo", () => {
  const f = fixture("missing");

  writeFile(f.siteDir, "index.html", "NO DEBE CAMBIAR");

  fs.unlinkSync(
    path.join(f.backupPath, "css/styles.css")
  );

  assert.throws(
    () => restore(f)
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "index.html"),
      "utf8"
    ),
    "NO DEBE CAMBIAR"
  );
});

// C. Archivo alterado.
test("C. Rechazar respaldo con contenido alterado", () => {
  const f = fixture("corrupted");

  writeFile(f.siteDir, "index.html", "NO DEBE CAMBIAR");

  writeFile(
    f.backupPath,
    "js/main.js",
    "CONTENIDO MANIPULADO"
  );

  assert.throws(
    () => restore(f),
    /no coincide/
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "index.html"),
      "utf8"
    ),
    "NO DEBE CAMBIAR"
  );
});

// D. Simulación de escritura interrumpida del respaldo.
test("D. Detectar respaldo incompleto por escritura interrumpida", () => {
  const f = fixture("interrupted-backup");

  // Simular que el proceso se detuvo después de escribir
  // solamente una parte del respaldo.
  fs.writeFileSync(
    path.join(f.backupPath, "index.html"),
    "<h1>Original"
  );

  writeFile(
    f.siteDir,
    "index.html",
    "SITIO QUE DEBE CONSERVARSE"
  );

  assert.throws(
    () => restore(f)
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "index.html"),
      "utf8"
    ),
    "SITIO QUE DEBE CONSERVARSE"
  );
});

// E. Simulación de fallo durante la recuperación.
test("E. Detectar y comprobar una recuperación parcial", () => {
  const f = fixture("partial-restore");

  writeFile(f.siteDir, "index.html", "MODIFICADO");
  writeFile(f.siteDir, "css/styles.css", "MODIFICADO");
  writeFile(f.siteDir, "js/main.js", "MODIFICADO");

  const originalCopyFileSync = fs.copyFileSync;
  let copyCalls = 0;

  try {
    fs.copyFileSync = function (...args) {
      copyCalls++;

      if (copyCalls === 2) {
        throw new Error("FALLO CONTROLADO DE ESCRITURA");
      }

      return originalCopyFileSync.apply(this, args);
    };

    assert.throws(
      () => restore(f),
      /FALLO CONTROLADO DE ESCRITURA/
    );
  } finally {
    fs.copyFileSync = originalCopyFileSync;
  }

  assert.equal(
    copyCalls,
    2,
    "No se produjo el fallo en la segunda copia."
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "index.html"),
      "utf8"
    ),
    ORIGINALS["index.html"],
    "El primer archivo debería haberse restaurado."
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "css/styles.css"),
      "utf8"
    ),
    "MODIFICADO",
    "El segundo archivo no debería haberse restaurado."
  );

  assert.equal(
    fs.readFileSync(
      path.join(f.siteDir, "js/main.js"),
      "utf8"
    ),
    "MODIFICADO",
    "El tercer archivo no debería haberse restaurado."
  );

  console.log(
    "  Fallo controlado detectado; se confirmó el estado parcial."
  );
});

try {
  console.log("Directorio aislado:", ROOT);

  console.log("\n========== RESULTADOS ==========");
  // Los resultados finales se muestran después del bloque.
} finally {
  // Se mantiene el entorno durante la ejecución de todos los casos.
}

console.log(`\nCorrectas: ${passed}`);
console.log(`Fallidas: ${failed}`);
console.log(`Total: ${passed + failed}`);

fs.rmSync(ROOT, {
  recursive: true,
  force: true
});

console.log("\nEntorno temporal eliminado.");

if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log("\nPRUEBAS DE INTEGRIDAD SUPERADAS.");
}
