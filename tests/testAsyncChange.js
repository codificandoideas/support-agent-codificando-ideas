// POST /api/change responde 202 enseguida y el resultado se consulta con GET /api/change/<id> (un túnel corta a los 60-100 s).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "async-change-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
fs.cpSync(path.join(__dirname, "fixtures/sitio"), siteDir, { recursive: true });
const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";
delete process.env.AGENT_TOKEN;
delete process.env.AGENT_DIRECT_MODE;

const originalHTML = fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
const newHTML = originalHTML.replace("Agente V3.3 funcionando correctamente", "Cambio asíncrono");

// El modelo tarda hasta que la prueba lo suelta: así se ve el estado "running" y el 202 no espera al flujo.
let releaseModel;
const modelGate = new Promise(resolve => { releaseModel = resolve; });

const originalFetch = global.fetch;
const reply = data => ({
  ok: true,
  status: 200,
  json: async () => ({ message: { content: JSON.stringify(data) } }),
  text: async () => ""
});
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  await modelGate;
  const prompt = JSON.parse(options.body).messages[0].content;
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    return reply({ explanation: "ok", changes: [{ file: "index.html", content: newHTML }], completedTasks: ["h1"], limitations: [] });
  }
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) {
    return reply({ approved: true, issues: [], review: "ok", verifiedTasks: ["h1"], unverifiedTasks: [] });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const { server, failInterruptedChanges } = require("../agente/server");
const { waitChange, previewIdOf } = require("./changeResult");

(async () => {
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async body => {
      const started = Date.now();
      const response = await originalFetch(`${base}/api/change`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body)
      });
      return { status: response.status, json: await response.json(), ms: Date.now() - started };
    };
    const getChange = async id => (await originalFetch(`${base}/api/change/${id}`)).json();

    // (5) Lo que falla antes de empezar da su código enseguida, no 202.
    const badJSON = await post("{no es json");
    assert.equal(badJSON.status, 400);
    assert.equal(badJSON.json.error, "El cuerpo debe ser JSON válido.");
    fs.appendFileSync(path.join(siteDir, "index.html"), "\n<!-- sin commit -->");
    const dirty = await post({ instruction: "Cambia el h1" });
    assert.equal(dirty.status, 409, JSON.stringify(dirty.json));
    assert.ok(!dirty.json.id, "sin id: el cambio no empezó");
    git("checkout", "--", "index.html");
    assert.deepEqual(Object.values(fs.existsSync(path.join(previewDir, "estado.json"))
      ? JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8")) : {}), [], "sin entradas en estado.json");
    console.log("✓ JSON inválido da 400 y sitio sin commit da 409, sin 202.");

    // (1) 202 con id y statusUrl aunque el modelo no conteste.
    const accepted = await post({ instruction: "Cambia el h1 a Cambio asíncrono" });
    assert.equal(accepted.status, 202, JSON.stringify(accepted.json));
    assert.match(accepted.json.id, /^[a-z0-9-]+$/);
    assert.equal(accepted.json.statusUrl, `/api/change/${accepted.json.id}`);
    assert.ok(accepted.ms < 1000, `el 202 tardó ${accepted.ms} ms`);
    console.log(`✓ POST responde 202 en ${accepted.ms} ms con id y statusUrl.`);

    // (2) Mientras corre: "running" sin resultado, y otro POST da 409 enseguida.
    const running = await getChange(accepted.json.id);
    assert.equal(running.status, "running");
    assert.equal(running.result, null);
    const second = await post({ instruction: "Otro cambio" });
    assert.equal(second.status, 409);
    assert.equal(second.json.code, "CHANGE_IN_PROGRESS");
    assert.ok(second.ms < 1000, `el 409 tardó ${second.ms} ms`);
    console.log("✓ En curso: GET da running y un segundo POST da 409 inmediato.");

    // Retry-After: 60 solo en el 409 de cambio en curso, con el mismo cuerpo de siempre.
    const busyPost = await originalFetch(`${base}/api/change`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction: "Otro" }) });
    assert.equal(busyPost.status, 409);
    assert.equal(busyPost.headers.get("retry-after"), "60");
    assert.deepEqual(await busyPost.json(), second.json);
    const busyApprove = await originalFetch(`${base}/api/change/${accepted.json.id}/approve`, { method: "POST" });
    assert.equal(busyApprove.status, 409);
    assert.equal(busyApprove.headers.get("retry-after"), "60");
    assert.deepEqual(await busyApprove.json(), { success: false, error: "Ya hay un cambio en curso." });
    console.log("✓ Los 409 de cambio en curso (POST y aprobar) traen Retry-After: 60.");

    // (3) Al terminar: vista previa pendiente con el resultado que antes devolvía el POST.
    releaseModel();
    const done = await waitChange(base, accepted.json.id);
    assert.equal(done.entry.status, "pending", JSON.stringify(done.entry));
    assert.equal(done.status, 200);
    assert.equal(done.body.httpStatus, 200);
    assert.equal(done.body.success, true);
    assert.equal(done.body.previewUrl, `${base}/preview/${previewIdOf(accepted.json.id)}/`);
    assert.equal(done.body.reviewUrl, `${base}/review/${accepted.json.id}`);
    assert.equal(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), originalHTML, "el sitio vivo no cambia hasta aprobar");
    console.log("✓ Al terminar GET da pending con previewUrl, reviewUrl y httpStatus 200.");

    // (4) Un "running" que quedó de un proceso muerto pasa a "failed" al arrancar.
    const stateFile = path.join(previewDir, "estado.json");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state["muerto-123"] = { status: "running", instruction: "x", updatedAt: new Date().toISOString() };
    fs.writeFileSync(stateFile, JSON.stringify(state));
    assert.deepEqual(failInterruptedChanges(), ["muerto-123"]);
    const dead = await getChange("muerto-123");
    assert.equal(dead.status, "failed");
    assert.equal(dead.result.success, false);
    assert.match(dead.result.error, /reinició/);
    assert.equal((await getChange(accepted.json.id)).status, "pending", "no toca los que no están running");
    console.log("✓ failInterruptedChanges marca como failed el cambio que quedó running.");

    // Otro 409 (ya decidido) no lleva Retry-After: reintentar no lo arregla.
    const decided = await originalFetch(`${base}/api/change/muerto-123/approve`, { method: "POST" });
    assert.equal(decided.status, 409);
    assert.equal(decided.headers.get("retry-after"), null);
    console.log("✓ Un 409 que no es de cambio en curso no trae Retry-After.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    global.fetch = originalFetch;
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
