const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");

const {
  restoreOriginalFiles
} = require("../agente/restoration");

const ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), "restoration-isolation-")
);

const ALLOWED = new Set([".html", ".css", ".js"]);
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
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function collectSiteFiles(dir, prefix = "") {
  const output = [];

  for (const entry of fs.readdirSync(dir, {
    withFileTypes: true
  })) {
    if (entry.name.startsWith(".")) continue;

    const absolute = path.join(dir, entry.name);
    const relative = path.posix.join(prefix, entry.name);

    if (entry.isDirectory()) {
      if (PRESERVED.has(entry.name)) continue;
      output.push(...collectSiteFiles(absolute, relative));
      continue;
    }

    if (
      entry.isFile() &&
      ALLOWED.has(path.extname(entry.name).toLowerCase())
    ) {
      output.push(relative);
    }
  }

  return output.sort();
}

function createCase(name, originalFiles) {
  const base = path.join(ROOT, name);
  const siteDir = path.join(base, "sitio");
  const backupPath = path.join(base, "backups");

  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(backupPath, { recursive: true });

  for (const [file, content] of Object.entries(originalFiles)) {
    writeFile(backupPath, file, content);
    writeFile(siteDir, file, content);
  }

  return { siteDir, backupPath };
}

function restore(context, originalFiles, retire = true) {
  return restoreOriginalFiles({
    backupPath: context.backupPath,
    originalFiles,
    siteDir: context.siteDir,
    collectSiteFiles,
    retire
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
    console.error(error.message);
  }
}

// 1. Restaurar HTML y CSS modificados.
test("Restaurar HTML, CSS y JS originales", () => {
  const original = {
    "index.html": "<h1>Original</h1>",
    "css/styles.css": "body { color: black; }",
    "js/main.js": "console.log('original');"
  };

  const context = createCase("content", original);

  writeFile(context.siteDir, "index.html", "<h1>Modificado</h1>");
  writeFile(context.siteDir, "css/styles.css", "body { color: red; }");
  writeFile(context.siteDir, "js/main.js", "console.log('modificado');");

  const result = restore(context, original);

  assert.equal(result.success, true);
  assert.equal(
    fs.readFileSync(path.join(context.siteDir, "index.html"), "utf8"),
    original["index.html"]
  );
  assert.equal(
    fs.readFileSync(path.join(context.siteDir, "css/styles.css"), "utf8"),
    original["css/styles.css"]
  );
  assert.equal(
    fs.readFileSync(path.join(context.siteDir, "js/main.js"), "utf8"),
    original["js/main.js"]
  );
});

// 2. Eliminar archivos inesperados.
test("Eliminar HTML, CSS y JS inesperados", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("unexpected", original);

  writeFile(context.siteDir, "index.html", "<h1>Modificado</h1>");
  writeFile(context.siteDir, "extra.html", "Extra");
  writeFile(context.siteDir, "css/extra.css", "body {}");
  writeFile(context.siteDir, "js/extra.js", "console.log('extra')");

  restore(context, original);

  assert.equal(fs.existsSync(path.join(context.siteDir, "extra.html")), false);
  assert.equal(fs.existsSync(path.join(context.siteDir, "css/extra.css")), false);
  assert.equal(fs.existsSync(path.join(context.siteDir, "js/extra.js")), false);
  assert.deepEqual(collectSiteFiles(context.siteDir), ["index.html"]);
});

// 3. Conservar archivos ocultos: el agente nunca los edita (collectSiteFiles los salta).
test("Conservar HTML, CSS y JS ocultos", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("hidden", original);

  writeFile(context.siteDir, ".unexpected.html", "Oculto");
  writeFile(context.siteDir, ".unexpected.css", "body {}");
  writeFile(context.siteDir, ".unexpected.js", "console.log('hidden')");

  restore(context, original);

  assert.equal(
    fs.existsSync(path.join(context.siteDir, ".unexpected.html")),
    true
  );
  assert.equal(
    fs.existsSync(path.join(context.siteDir, ".unexpected.css")),
    true
  );
  assert.equal(
    fs.existsSync(path.join(context.siteDir, ".unexpected.js")),
    true
  );
});

// 4. Conservar archivos ajenos al agente.
test("Conservar archivos .env", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("env", original);

  writeFile(context.siteDir, ".env", "SECRET=test");
  restore(context, original);

  assert.equal(
    fs.readFileSync(path.join(context.siteDir, ".env"), "utf8"),
    "SECRET=test"
  );
});

// 5. Conservar directorios protegidos.
test("Conservar assets y node_modules", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("preserved", original);

  writeFile(context.siteDir, "assets/image.txt", "imagen");
  writeFile(context.siteDir, "node_modules/example/data.txt", "dependencia");

  restore(context, original);

  assert.equal(
    fs.existsSync(path.join(context.siteDir, "assets/image.txt")),
    true
  );

  assert.equal(
    fs.existsSync(path.join(context.siteDir, "node_modules/example/data.txt")),
    true
  );
});

// 5b. Recursos y archivos no administrados quedan con su contenido (venía de testRestoration.js y testIntegratedRestoration.js).
test("Conservar assets, dist, build y archivos no administrados", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("unmanaged", original);
  const kept = {
    "assets/logo.png": "IMAGEN",
    "assets/extra.js": "RECURSO",
    "documento.txt": "IMPORTANTE",
    "dist/x.js": "contenido-dist",
    "build/x.js": "contenido-build"
  };

  for (const [file, content] of Object.entries(kept)) {
    writeFile(context.siteDir, file, content);
  }

  restore(context, original);

  for (const [file, content] of Object.entries(kept)) {
    assert.equal(fs.readFileSync(path.join(context.siteDir, file), "utf8"), content, file);
  }
});

// 6. Saltar enlaces simbólicos.
test("Saltar enlaces simbólicos sin modificar su destino", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("symlink", original);
  const outside = path.join(ROOT, "outside.txt");

  fs.writeFileSync(outside, "SEGURIDAD");

  fs.symlinkSync(
    outside,
    path.join(context.siteDir, "unexpected.html")
  );

  restore(context, original);

  assert.equal(fs.lstatSync(path.join(context.siteDir, "unexpected.html")).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(outside, "utf8"), "SEGURIDAD");
  assert.equal(
    fs.readFileSync(path.join(context.siteDir, "index.html"), "utf8"),
    "<h1>Original</h1>"
  );
});

// 7. Rechazar rutas fuera del respaldo.
test("Rechazar rutas que salen del directorio permitido", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("traversal", original);
  const outside = path.join(ROOT, "outside.html");

  fs.writeFileSync(outside, "NO MODIFICAR");

  assert.throws(
    () => restore(context, {
      "../outside.html": "CONTENIDO MALICIOSO"
    }),
    /Ruta fuera del directorio permitido/
  );

  assert.equal(fs.readFileSync(outside, "utf8"), "NO MODIFICAR");
  assert.equal(
    fs.readFileSync(path.join(context.siteDir, "index.html"), "utf8"),
    "<h1>Original</h1>"
  );
});

// 8. Una página creada a mano durante el cambio se aparta al respaldo, no se pierde.
test("Apartar a .retirados lo creado a mano durante el cambio", () => {
  const original = {
    "index.html": "<h1>Original</h1>"
  };

  const context = createCase("retirados", original);

  writeFile(context.siteDir, "blog/nueva.html", "<h1>Hecha a mano</h1>");
  writeFile(context.siteDir, "index.html.agent-tmp", "temporal");

  assert.deepEqual(restore(context, original).retiredFiles, ["blog/nueva.html"]);

  assert.equal(fs.existsSync(path.join(context.siteDir, "blog/nueva.html")), false);
  assert.equal(
    fs.readFileSync(path.join(context.backupPath, ".retirados/blog/nueva.html"), "utf8"),
    "<h1>Hecha a mano</h1>"
  );
  assert.equal(fs.existsSync(path.join(context.siteDir, "index.html.agent-tmp")), false);
  assert.equal(fs.existsSync(path.join(context.backupPath, ".retirados/index.html.agent-tmp")), false);

  // Una segunda restauración no tropieza con .retirados.
  restore(context, original);
});

// 8b. Respaldo en otro disco: rename da EXDEV y se copia y borra; la página igual acaba en .retirados.
test("Apartar a .retirados con EXDEV (otro disco)", () => {
  const original = { "index.html": "<h1>Original</h1>" };
  const context = createCase("retirados-exdev", original);
  writeFile(context.siteDir, "otra.html", "<h1>Hecha a mano</h1>");
  const rename = fs.renameSync;
  let exdev = 0;
  fs.renameSync = function (from, to) {
    if (!exdev && String(from).endsWith("otra.html")) {
      exdev++;
      const error = new Error("EXDEV: cross-device link not permitted");
      error.code = "EXDEV";
      throw error;
    }
    return rename.apply(this, arguments);
  };
  try {
    assert.deepEqual(restore(context, original).retiredFiles, ["otra.html"]);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(exdev, 1, "debió pasar por la rama EXDEV");
  assert.equal(fs.existsSync(path.join(context.siteDir, "otra.html")), false);
  assert.equal(fs.readFileSync(path.join(context.backupPath, ".retirados/otra.html"), "utf8"), "<h1>Hecha a mano</h1>");
});

// 9. En la vista previa (retire: false) lo sobrante es del agente: se borra y el respaldo no guarda .retirados.
test("Sin retire se borra lo sobrante", () => {
  const original = { "index.html": "<h1>Original</h1>" };
  const context = createCase("sin-retirar", original);
  writeFile(context.siteDir, "nueva.html", "<h1>Del agente</h1>");

  assert.deepEqual(restore(context, original, false).retiredFiles, []);
  assert.equal(fs.existsSync(path.join(context.siteDir, "nueva.html")), false);
  assert.equal(fs.existsSync(path.join(context.backupPath, ".retirados")), false);
});

console.log("\n========== RESULTADOS ==========");
console.log(`Correctas: ${passed}`);
console.log(`Fallidas: ${failed}`);
console.log(`Total: ${passed + failed}`);

fs.rmSync(ROOT, {
  recursive: true,
  force: true
});

if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log("\nTODAS LAS PRUEBAS SUPERADAS.");
}
