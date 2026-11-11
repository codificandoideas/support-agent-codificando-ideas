const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const {
  restoreOriginalFiles
} = require("../agente/restoration");

const PRESERVED = [
  "assets",
  "node_modules",
  "dist",
  "build",
  ".git"
];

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
      if (PRESERVED.includes(entry.name)) continue;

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

function writeFile(root, relative, content) {
  const target = path.join(root, relative);

  fs.mkdirSync(path.dirname(target), {
    recursive: true
  });

  fs.writeFileSync(target, content, "utf8");
}

const temporaryRoots = new Set();

function fixture() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "restoration-test-")
  );

  temporaryRoots.add(root);

  const siteDir = path.join(root, "sitio");
  const backupPath = path.join(root, "backup");

  const originalFiles = {
    "index.html": "<h1>Original</h1>",
    "css/styles.css": "body { color: black; }",
    "js/main.js": "console.log('original');"
  };

  for (const [file, content] of Object.entries(originalFiles)) {
    writeFile(siteDir, file, content);
    writeFile(backupPath, file, content);
  }

  function restore() {
    return restoreOriginalFiles({
      backupPath,
      originalFiles,
      siteDir,
      collectSiteFiles
    });
  }

  return {
    root,
    siteDir,
    backupPath,
    originalFiles,
    restore
  };
}

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

const tests = [
  {
    name: "1. Restauración normal de archivos originales",

    run() {
      const f = fixture();

      writeFile(f.siteDir, "index.html", "Contenido modificado");
      writeFile(f.siteDir, "css/styles.css", "CSS modificado");
      writeFile(f.siteDir, "js/main.js", "JS modificado");

      const result = f.restore();

      assert(result.success, "La restauración no fue exitosa.");
      assert(result.restoredFiles === 3, "Cantidad incorrecta.");

      for (const [file, content] of Object.entries(f.originalFiles)) {
        assert(
          fs.readFileSync(path.join(f.siteDir, file), "utf8") === content,
          `No se recuperó ${file}.`
        );
      }
    }
  },

  {
    name: "2. Eliminar archivos HTML, CSS y JS inesperados",

    run() {
      const f = fixture();

      writeFile(f.siteDir, "extra.html", "Extra");
      writeFile(f.siteDir, "css/extra.css", "Extra");
      writeFile(f.siteDir, "js/extra.js", "Extra");

      f.restore();

      assert(
        !fs.existsSync(path.join(f.siteDir, "extra.html")),
        "No se eliminó extra.html."
      );

      assert(
        !fs.existsSync(path.join(f.siteDir, "css/extra.css")),
        "No se eliminó extra.css."
      );

      assert(
        !fs.existsSync(path.join(f.siteDir, "js/extra.js")),
        "No se eliminó extra.js."
      );
    }
  },

  {
    name: "3. Conservar assets y archivos no administrados",

    run() {
      const f = fixture();

      writeFile(f.siteDir, "assets/logo.png", "IMAGEN");
      writeFile(f.siteDir, "assets/extra.js", "RECURSO");
      writeFile(f.siteDir, "documento.txt", "IMPORTANTE");

      f.restore();

      assert(
        fs.existsSync(path.join(f.siteDir, "assets/logo.png")),
        "Se eliminó una imagen."
      );

      assert(
        fs.existsSync(path.join(f.siteDir, "assets/extra.js")),
        "Se alteró un recurso de assets."
      );

      assert(
        fs.existsSync(path.join(f.siteDir, "documento.txt")),
        "Se eliminó un archivo no administrado."
      );
    }
  },

  {
    name: "4. Conservar directorios protegidos",

    run() {
      const f = fixture();

      for (const directory of PRESERVED) {
        if (directory === ".git") continue;

        writeFile(
          f.siteDir,
          `${directory}/preservar.js`,
          `contenido-${directory}`
        );
      }

      f.restore();

      for (const directory of PRESERVED) {
        if (directory === ".git") continue;

        assert(
          fs.existsSync(
            path.join(f.siteDir, directory, "preservar.js")
          ),
          `Se alteró el directorio ${directory}.`
        );
      }
    }
  },

  {
    name: "5. Rechazar respaldo incorrecto sin modificar el sitio",

    run() {
      const f = fixture();

      writeFile(f.siteDir, "index.html", "Contenido que no debe cambiar");

      writeFile(
        f.backupPath,
        "index.html",
        "Respaldo manipulado"
      );

      let rejected = false;

      try {
        f.restore();
      } catch (error) {
        rejected = error.message.includes("no coincide");
      }

      assert(rejected, "Se aceptó un respaldo incorrecto.");

      assert(
        fs.readFileSync(
          path.join(f.siteDir, "index.html"),
          "utf8"
        ) === "Contenido que no debe cambiar",
        "El sitio fue modificado después del rechazo."
      );
    }
  },

  {
    name: "6. Rechazar enlaces simbólicos inesperados",

    run() {
      const f = fixture();

      const externalFile = path.join(f.root, "external.txt");

      fs.writeFileSync(externalFile, "EXTERNO");

      fs.symlinkSync(
        externalFile,
        path.join(f.siteDir, "enlace.txt")
      );

      let rejected = false;

      try {
        f.restore();
      } catch (error) {
        rejected = error.message.includes("enlace simbólico");
      }

      assert(rejected, "Se aceptó un enlace simbólico inesperado.");

      assert(
        fs.readFileSync(
          path.join(f.siteDir, "index.html"),
          "utf8"
        ) === f.originalFiles["index.html"],
        "Se modificó el sitio antes de rechazar el enlace."
      );
    }
  }
];

let passed = 0;
let failed = 0;

console.log("\n========== PRUEBAS DE RESTAURACIÓN V3.3 ==========\n");

for (const test of tests) {
  try {
    test.run();
    passed++;

    console.log(`✓ ${test.name}`);
  } catch (error) {
    failed++;

    console.error(`✗ ${test.name}`);
    console.error(`  ${error.message}`);
  } finally {
    for (const root of temporaryRoots) {
      fs.rmSync(root, {
        recursive: true,
        force: true
      });

      temporaryRoots.delete(root);
    }
  }
}

console.log("\n========== RESULTADOS ==========");
console.log(`Correctas: ${passed}`);
console.log(`Fallidas:  ${failed}`);
console.log(`Total:     ${tests.length}`);

process.exitCode = failed === 0 ? 0 : 1;
