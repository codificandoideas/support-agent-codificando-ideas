const assert = require("node:assert/strict");

const {
  verifyFileIntegrity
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

console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
