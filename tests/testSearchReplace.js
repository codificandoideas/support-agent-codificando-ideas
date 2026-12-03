// Buscar/reemplazar: el modelo devuelve fragmentos { find, replace } y el agente arma el archivo completo.
// Flujo real (handleChange + Playwright) con Ollama simulado, sobre una copia de tests/fixtures/sitio.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "search-replace-test-"));
const siteDir = path.join(tempRoot, "sitio");
const fixture = path.join(__dirname, "fixtures", "sitio");
const smallHTML = fs.readFileSync(path.join(fixture, "index.html"), "utf8");

// Página realista de ~40 KB: muchas tarjetas de servicio con textos distintos y class="card" repetido.
const cards = Array.from({ length: 210 }, (_, i) => `        <article class="card">
            <h3>Servicio ${i + 1}</h3>
            <p>Atendemos el proyecto <strong>número ${i + 1}</strong> con asesoría, diseño y soporte.</p>
        </article>`).join("\n");
const bigHTML = smallHTML.replace("    <footer", `    <section class="catalogo">\n${cards}\n    </section>\n\n    <footer`);

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.AGENT_PORT = "0";
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

let scenario = {};
let calls = {};

function reply(data) {
  const content = JSON.stringify(data);
  calls.replyChars.push(content.length);
  return { ok: true, status: 200, json: async () => ({ message: { content } }), text: async () => "" };
}

global.fetch = async (_url, options) => {
  const [system, user] = JSON.parse(options.body).messages.map(message => message.content);
  const plan = changes => reply({ explanation: "Plan simulado.", changes, completedTasks: ["Título"], limitations: [] });
  if (system.includes("agente de mantenimiento web")) {
    calls.editorPrompt = system;
    // El modelo intenta devolver el archivo completo y se corta en num_predict.
    if (scenario.editor === "cortado") return { ok: true, status: 200, json: async () => ({ done_reason: "length", message: { content: "{" } }), text: async () => "" };
    return plan(scenario.editor);
  }
  if (system.includes("Corrige una propuesta de cambios web")) {
    calls.repairSystem = system;
    calls.repairIssues = JSON.parse(/PROBLEMAS DETECTADOS:\n(.*)$/s.exec(user)[1]);
    calls.repairProposal = JSON.parse(/PROPUESTA INCOMPLETA:\n(.*?)\n\nPROBLEMAS DETECTADOS/s.exec(user)[1]);
    calls.repairs = (calls.repairs || 0) + 1;
    return plan(Array.isArray(scenario.repair?.[0]) ? scenario.repair[calls.repairs - 1] : scenario.repair);
  }
  if (system.includes("revisor independiente de cambios web")) {
    calls.reviewChars = system.length + user.length;
    return reply({ approved: true, issues: [], review: "ok" });
  }
  if (system.includes("verificador independiente de modificaciones web")) {
    return reply({ approved: true, issues: [], review: "ok", verifiedTasks: ["Título"], unverifiedTasks: [] });
  }
  throw new Error("Solicitud no reconocida: " + system.slice(0, 80));
};

const { handleChange, validateChanges } = require("../agente/server");

function resetSite(html) {
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.cpSync(fixture, siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), html);
}

async function run(html, editor, repair) {
  resetSite(html);
  scenario = { editor, repair };
  calls = { replyChars: [] };
  return handleChange("Cambia el título principal");
}

const readIndex = () => fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
const TITLE = "<h1>Agente V3.3 funcionando correctamente</h1>";
const NEW_TITLE = "<h1>Agente con buscar y reemplazar</h1>";
const goodEdit = [{ file: "index.html", edits: [{ find: TITLE, replace: NEW_TITLE }] }];

(async () => {
  try {
    assert.ok(bigHTML.length > 38000 && bigHTML.length < 50000, `La página grande mide ${bigHTML.length}.`);

    // (a) find único: se aplica y el resto del archivo queda igual; dos edits sin solaparse en cualquier orden.
    let result = await run(smallHTML, [{ file: "index.html", edits: [
      { find: "<p>© 2026 Mi Empresa</p>", replace: "<p>© 2026 Mi Empresa S.A.</p>" },
      { find: TITLE, replace: NEW_TITLE }
    ] }]);
    assert.equal(result.success, true, result.message);
    assert.equal(calls.repairSystem, undefined, "Un find único no necesita reparación.");
    assert.equal(readIndex(), smallHTML.replace(TITLE, NEW_TITLE).replace("<p>© 2026 Mi Empresa</p>", "<p>© 2026 Mi Empresa S.A.</p>"));
    console.log("✓ (a) find único aplicado sobre el archivo completo.");

    // (b) find inexistente: el issue (archivo + find) llega a la reparación y la segunda respuesta corrige.
    result = await run(smallHTML, [{ file: "index.html", edits: [{ find: "<h1>Agente V9 funcionando</h1>", replace: NEW_TITLE }] }], goodEdit);
    assert.equal(result.success, true, result.message);
    assert.ok(calls.repairIssues.some(issue => issue.includes("index.html") && issue.includes("Agente V9 funcionando") && issue.includes("no aparece")), JSON.stringify(calls.repairIssues));
    assert.equal(readIndex(), smallHTML.replace(TITLE, NEW_TITLE));
    console.log("✓ (b) find inexistente → reparación → corregido.");

    // (c) find repetido (class="card" está en 210 tarjetas): no se aplica nada y va a reparación.
    result = await run(bigHTML, [{ file: "index.html", edits: [
      { find: TITLE, replace: NEW_TITLE },
      { find: "<article class=\"card\">", replace: "<article class=\"card destacada\">" }
    ] }], goodEdit);
    assert.equal(result.success, true, result.message);
    assert.ok(calls.repairIssues.some(issue => issue.includes("index.html") && issue.includes("más de una vez")), JSON.stringify(calls.repairIssues));
    assert.equal(readIndex(), bigHTML.replace(TITLE, NEW_TITLE), "Del primer plan no debió aplicarse ningún edit.");
    console.log("✓ (c) find repetido → reparación, sin aplicar el plan roto.");

    // (d) página de ~40 KB editada con una respuesta pequeña: el archivo final es el original con solo ese fragmento cambiado.
    result = await run(bigHTML, goodEdit);
    assert.equal(result.success, true, result.message);
    assert.equal(calls.repairSystem, undefined);
    assert.ok(calls.replyChars[0] < 500, `La respuesta del editor midió ${calls.replyChars[0]} caracteres.`);
    assert.equal(readIndex(), bigHTML.replace(TITLE, NEW_TITLE));
    // Al revisor le llegan los edits, no el archivo completo dos veces (ANTES + DESPUÉS desbordaba el prompt).
    assert.ok(calls.reviewChars < 60000, `El prompt del revisor midió ${calls.reviewChars} caracteres.`);
    console.log(`✓ (d) página de ${bigHTML.length} caracteres editada con una respuesta de ${calls.replyChars[0]}.`);

    // (e) formato antiguo { file, content } todavía aceptado.
    result = await run(smallHTML, [{ file: "index.html", content: smallHTML.replace(TITLE, NEW_TITLE) }]);
    assert.equal(result.success, true, result.message);
    assert.equal(readIndex(), smallHTML.replace(TITLE, NEW_TITLE));
    console.log("✓ (e) formato { content } aceptado.");

    // (f) Punto 5: ningún prompt pide ya el archivo completo, así que una página grande no obliga al modelo
    // a devolver más de NUM_PREDICT (lo que daba "se cortó dos veces"). Ver el comentario sobre applyEdits.
    assert.ok(calls.editorPrompt.includes("No devuelvas archivos completos") && !/contenido COMPLETO/i.test(calls.editorPrompt));
    await run(smallHTML, [{ file: "index.html", edits: [{ find: "no está", replace: "x" }] }], goodEdit);
    assert.ok(calls.repairSystem.includes("No devuelvas archivos completos") && !/contenido COMPLETO/i.test(calls.repairSystem));
    // Si el modelo igual intenta el archivo completo y se corta, el error nombra la página grande.
    await assert.rejects(run(bigHTML, "cortado"), /index\.html \(\d+ caracteres\) no cabe completo/);
    console.log("✓ (f) editor y reparación piden edits; página que no cabe → error claro.");

    // (g) la primera reparación también trae un find malo: se reintenta una vez con ese error antes de abandonar.
    const badEdit = [{ file: "index.html", edits: [{ find: "<h1>Agente V8</h1>", replace: NEW_TITLE }] }];
    result = await run(smallHTML, badEdit, [badEdit, goodEdit]);
    assert.equal(result.success, true, result.message);
    assert.equal(calls.repairs, 2);
    assert.ok(calls.repairIssues.some(issue => issue.includes("Agente V8")), JSON.stringify(calls.repairIssues));
    assert.equal(readIndex(), smallHTML.replace(TITLE, NEW_TITLE));
    console.log("✓ (g) primera reparación con find malo → un reintento.");

    // (h) un find falla pero el otro edit es bueno: la reparación recibe el plan crudo con el edit bueno, no [].
    result = await run(smallHTML, [{ file: "index.html", edits: [{ find: TITLE, replace: NEW_TITLE }, { find: "<h1>no existe</h1>", replace: "x" }] }], goodEdit);
    assert.equal(result.success, true, result.message);
    assert.ok(calls.repairProposal.some(change => change.edits?.some(edit => edit.find === TITLE && edit.replace === NEW_TITLE)), JSON.stringify(calls.repairProposal));
    assert.equal(readIndex(), smallHTML.replace(TITLE, NEW_TITLE));
    console.log("✓ (h) find fallido → la reparación conserva el edit bueno.");

    // Detalles de applyEdits vía validateChanges: solapes, "$" literal, edits gana a content, nada se aplica si uno falla.
    const files = { "index.html": smallHTML };
    assert.throws(() => validateChanges({ changes: [{ file: "index.html", edits: [
      { find: "Agente V3.3", replace: "A" }, { find: "V3.3 funcionando", replace: "B" }
    ] }] }, files), /se solapan/);
    assert.throws(() => validateChanges({ changes: [{ file: "index.html", edits: [{ find: "", replace: "x" }] }] }, files), /find \(no vacío\)/);
    const [dollar] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: TITLE, replace: "<h1>$& $1 $$</h1>" }] }] }, files);
    assert.equal(dollar.content, smallHTML.replace(TITLE, () => "<h1>$& $1 $$</h1>"));
    // Un "at"/"end" del modelo no mueve el reemplazo: se aplica donde está el find.
    const [moved] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: TITLE, replace: NEW_TITLE, at: 0, end: 60 }] }] }, files);
    assert.equal(moved.content, smallHTML.replace(TITLE, NEW_TITLE));
    // edits vacío no descarta el content que viene al lado.
    const [fallback] = validateChanges({ changes: [{ file: "index.html", edits: [], content: smallHTML.replace(TITLE, NEW_TITLE) }] }, files);
    assert.equal(fallback.content, smallHTML.replace(TITLE, NEW_TITLE));
    const [both] = validateChanges({ changes: [{ file: "index.html", content: "ignorado", edits: [{ find: TITLE, replace: NEW_TITLE }] }] }, files);
    assert.equal(both.content, smallHTML.replace(TITLE, NEW_TITLE));
    // Las validaciones de ruta siguen antes de aplicar edits.
    assert.throws(() => validateChanges({ changes: [{ file: "../fuera.html", edits: [{ find: "a", replace: "b" }] }] }, files));
    assert.throws(() => validateChanges({ changes: [{ file: "nuevo.html", edits: [{ find: "a", replace: "b" }] }] }, files));
    // CRLF: un find de varias líneas con \n calza y el reemplazo conserva \r\n.
    const crlf = { "index.html": "<main>\r\n  <h1>A</h1>\r\n  <p>B</p>\r\n</main>\r\n" };
    const [crlfOut] = validateChanges({ changes: [{ file: "index.html", edits: [{ find: "<h1>A</h1>\n  <p>B</p>", replace: "<h1>C</h1>\n  <p>D</p>" }] }] }, crlf);
    assert.ok(crlfOut.content.includes("<h1>C</h1>\r\n  <p>D</p>") && !/[^\r]\n/.test(crlfOut.content), JSON.stringify(crlfOut.content));
    assert.throws(() => validateChanges({ changes: [{ file: "index.html", edits: [{ find: "<p>B</p>\n", replace: "x" }] }] },
      { "index.html": "<p>B</p>\r\n<p>B</p>\r\n" }), /más de una vez/);
    // Mismo archivo en dos entradas con edits: se unen; si se repite el find falla; con content sigue siendo duplicado.
    const footerEdit = { find: "<p>© 2026 Mi Empresa</p>", replace: "<p>© 2026 Mi Empresa S.A.</p>" };
    const merged = validateChanges({ changes: [{ file: "index.html", edits: [{ find: TITLE, replace: NEW_TITLE }] }, { file: "index.html", edits: [footerEdit] }] }, files);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].content, smallHTML.replace(TITLE, NEW_TITLE).replace(footerEdit.find, footerEdit.replace));
    assert.throws(() => validateChanges({ changes: [{ file: "index.html", edits: [{ find: TITLE, replace: "A" }] }, { file: "index.html", edits: [{ find: TITLE, replace: "B" }] }] }, files), /se solapan|más de una vez/);
    assert.throws(() => validateChanges({ changes: [{ file: "index.html", content: smallHTML }, { file: "index.html", edits: [{ find: TITLE, replace: NEW_TITLE }] }] }, files), /archivo duplicado/);
    console.log("✓ applyEdits: solapes, find vacío, \"$\" literal, edits sobre content y rutas inválidas.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error.stack || error.message);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
