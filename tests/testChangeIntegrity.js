const assert = require("node:assert/strict");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  verifyFileIntegrity,
  hashSiteFiles,
  verifyOtherFiles
} = require("../agente/changeIntegrity");

const originalFiles = {
  "index.html": "<h1>Original</h1>",
  "css/styles.css": "body { color: black; }",
  "js/main.js": "console.log('original');"
};

const proposedChanges = [
  {
    file: "index.html",
    content: "<h1>Modificado</h1>"
  }
];

function runTest(name, actualFiles, expectedApproved) {
  const result = verifyFileIntegrity(
    originalFiles,
    proposedChanges,
    actualFiles
  );

  assert.equal(
    result.approved,
    expectedApproved,
    `Resultado incorrecto: ${name}`
  );

  console.log(`✓ ${name}`);

  if (!result.approved) {
    console.log("  Problemas detectados:", result.issues);
  }
}

console.log("\n========== PRUEBAS DE INTEGRIDAD V3.3 ==========\n");

// 1. Modificación autorizada.
runTest(
  "Modificación autorizada",
  {
    ...originalFiles,
    "index.html": "<h1>Modificado</h1>"
  },
  true
);

// 2. Modificación de archivo no autorizado.
runTest(
  "Modificación no autorizada",
  {
    ...originalFiles,
    "index.html": "<h1>Modificado</h1>",
    "css/styles.css": "body { color: red; }"
  },
  false
);

// 3. Archivo inesperado.
runTest(
  "Archivo inesperado",
  {
    ...originalFiles,
    "index.html": "<h1>Modificado</h1>",
    "js/inesperado.js": "console.log('extra');"
  },
  false
);

// 4. Archivo original eliminado.
runTest(
  "Archivo original eliminado",
  {
    "index.html": "<h1>Modificado</h1>",
    "js/main.js": "console.log('original');"
  },
  false
);

// 5. Propuesta no aplicada correctamente.
runTest(
  "Contenido diferente de la propuesta",
  {
    ...originalFiles,
    "index.html": "<h1>Otro contenido</h1>"
  },
  false
);

// 6. Imágenes y otros archivos que el agente no edita.
const siteDir = fs.mkdtempSync(path.join(os.tmpdir(), "integridad-"));
try {
  fs.mkdirSync(path.join(siteDir, "assets"));
  fs.writeFileSync(path.join(siteDir, "index.html"), "<h1>Original</h1>");
  fs.writeFileSync(path.join(siteDir, "assets", "logo.png"), Buffer.from([1, 2, 3]));
  const managed = { "index.html": "<h1>Original</h1>" };
  const before = hashSiteFiles(siteDir);

  fs.writeFileSync(path.join(siteDir, "index.html"), "<h1>Modificado</h1>");
  assert.deepEqual(verifyOtherFiles(before, hashSiteFiles(siteDir), managed), []);
  console.log("✓ Editar HTML no afecta la huella de las imágenes");

  fs.writeFileSync(path.join(siteDir, "assets", "logo.png"), Buffer.from([9]));
  assert.match(verifyOtherFiles(before, hashSiteFiles(siteDir), managed)[0], /assets\/logo\.png/);
  console.log("✓ Imagen modificada");

  fs.rmSync(path.join(siteDir, "assets", "logo.png"));
  assert.match(verifyOtherFiles(before, hashSiteFiles(siteDir), managed)[0], /assets\/logo\.png/);
  console.log("✓ Imagen eliminada");

  fs.writeFileSync(path.join(siteDir, "assets", "logo.png"), Buffer.from([1, 2, 3]));
  fs.writeFileSync(path.join(siteDir, "assets", "nueva.jpg"), "x");
  assert.match(verifyOtherFiles(before, hashSiteFiles(siteDir), managed)[0], /assets\/nueva\.jpg/);
  console.log("✓ Imagen inesperada");
} finally {
  fs.rmSync(siteDir, { recursive: true, force: true });
}

console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
