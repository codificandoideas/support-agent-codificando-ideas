// GET /api/health para un monitor externo: 503 si Ollama, el sitio, un cambio atascado o los fallos seguidos lo
// justifican; y los cambios fallidos quedan en historial.jsonl con lo que tardaron. Ollama simulado (fetch).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

process.umask(0o022);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "health-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
fs.cpSync(path.join(__dirname, "fixtures/sitio"), siteDir, { recursive: true });
const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");

const TOKEN = "token-de-prueba-123456";
Object.assign(process.env, {
  AGENT_SITE_DIR: siteDir,
  AGENT_PREVIEW_DIR: previewDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  OLLAMA_URL: "http://127.0.0.1:1/api/chat",
  OLLAMA_MODEL: "test-model",
  AGENT_TOKEN: TOKEN
});
delete process.env.AGENT_DIRECT_MODE;

// tags: "ok" | "caido" | "sin-modelo". El chat espera a que la prueba lo suelte y responde un 500.
let tags = "ok";
let tagCalls = 0;
let chatCalls = 0;
let releaseModel;
const modelGate = new Promise(resolve => { releaseModel = resolve; });
const originalFetch = global.fetch;
global.fetch = async (url, options) => {
  if (!String(url).startsWith("http://127.0.0.1:1/")) return originalFetch(url, options);
  if (String(url).endsWith("/api/tags")) {
    tagCalls++;
    if (tags === "caido") throw new TypeError("fetch failed");
    const models = tags === "ok" ? [{ name: "otro:latest" }, { name: "test-model" }] : [{ name: "otro:latest" }];
    return { ok: true, status: 200, json: async () => ({ models }) };
  }
  chatCalls++;
  await modelGate;
  return { ok: false, status: 500, text: async () => '{"error":"otro error"}' };
};

const { server } = require("../agente/server");
const { waitChange } = require("./changeResult");

const stateFile = path.join(previewDir, "estado.json");
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const writeState = state => { fs.mkdirSync(previewDir, { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state)); };
const fail = minutes => ({ status: "failed", instruction: "x", updatedAt: ago(minutes), result: { success: false, error: "e", seconds: 10 } });
const ok = minutes => ({ status: "finished", instruction: "x", updatedAt: ago(minutes), result: { success: true, seconds: 30 } });

(async () => {
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const health = async (headers = auth) => {
      const response = await originalFetch(`${base}/api/health`, { headers });
      return { status: response.status, json: await response.json() };
    };

    // Todo bien, sin cambios todavía.
    let result = await health();
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.ok, true);
    assert.equal(result.json.model, "test-model");
    assert.equal(result.json.siteDirectory, siteDir);
    assert.equal(result.json.editOnly, true);
    assert.equal(result.json.checks.ollama.ok, true);
    assert.equal(typeof result.json.checks.ollama.ms, "number");
    assert.deepEqual(result.json.checks.site, { ok: true, head: git("rev-parse", "HEAD"), conflicto: false });
    assert.deepEqual(result.json.checks.change, { running: false });
    assert.deepEqual(result.json.checks.backups, { withRetired: 0 });
    // Un respaldo con .retirados (no caduca) se cuenta para que alguien lo revise.
    fs.mkdirSync(path.join(tempRoot, "backups", "2026-01-01T00-00-00-000Z", ".retirados"), { recursive: true });
    assert.deepEqual((await health()).json.checks.backups, { withRetired: 1 });
    fs.rmSync(path.join(tempRoot, "backups", "2026-01-01T00-00-00-000Z"), { recursive: true });
    assert.deepEqual(result.json.last24h, { finished: 0, failed: 0, approved: 0, rejected: 0, pending: 0, avgSeconds: null, consecutiveFailures: 0 });
    assert.equal(chatCalls, 0, "health nunca llama al modelo");
    console.log("✓ Todo bien: 200 y ok=true, sin llamar a gemma.");

    assert.equal((await health({})).status, 401);
    assert.equal((await health({ Authorization: "Bearer mala" })).status, 401);
    console.log("✓ Sin contraseña: 401.");

    tags = "caido";
    result = await health();
    assert.equal(result.status, 503);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.checks.ollama.ok, false);
    assert.match(result.json.checks.ollama.error, /fetch failed/);
    tags = "sin-modelo";
    result = await health();
    assert.equal(result.status, 503);
    assert.match(result.json.checks.ollama.error, /test-model/);
    tags = "ok";
    console.log("✓ Ollama caído o sin el modelo: 503.");

    // Así guarda startChange un "no se pudo" legítimo (pedido fuera de alcance, plan en bucle, ambiguo): finished y 422.
    const noPudo = (minutes, extra = {}) => ({ status: "finished", instruction: "x", updatedAt: ago(minutes), result: { success: false, applied: false, message: "no se pudo", seconds: 20, httpStatus: 422, ...extra } });
    writeState({ a: fail(30), b: fail(20), c: fail(10), d: ok(60 * 30) });
    result = await health();
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.equal(result.json.last24h.consecutiveFailures, 3);
    assert.equal(result.json.last24h.failed, 3);
    assert.equal(result.json.last24h.finished, 0, "el éxito de hace 30 h no cuenta");
    assert.equal(result.json.last24h.avgSeconds, 10);
    writeState({ a: noPudo(30, { status: "model_loop" }), b: noPudo(20, { status: "not_satisfied" }), c: noPudo(10, { limitations: ["agregar secciones no se puede"] }) });
    result = await health();
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.last24h.consecutiveFailures, 0);
    assert.equal(result.json.last24h.finished, 3);
    // Un error técnico guardado como finished (5xx o con error) sí cuenta.
    writeState({ a: noPudo(30, { httpStatus: 500 }), b: noPudo(20, { error: "Ollama respondió 500" }), c: fail(10) });
    result = await health();
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.equal(result.json.last24h.consecutiveFailures, 3);
    console.log("✓ 3 \"no se pudo\" legítimos seguidos: 200; 3 errores técnicos: 503.");
    writeState({ a: fail(30), b: fail(20), c: ok(10), d: fail(40) });
    result = await health();
    assert.equal(result.status, 200, JSON.stringify(result.json));
    assert.equal(result.json.last24h.consecutiveFailures, 0);
    // Un pendiente de hace 10 h que se aprueba ahora renueva updatedAt, pero no corta la racha.
    writeState({ a: fail(30), b: fail(20), c: fail(10), p: { status: "approved", instruction: "x", updatedAt: ago(1), finishedAt: ago(600), result: { success: true, seconds: 40 } } });
    result = await health();
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.equal(result.json.last24h.consecutiveFailures, 3);
    writeState({ c: ok(40), a: fail(30), b: fail(20) });
    result = await health();
    assert.equal(result.status, 200);
    assert.equal(result.json.last24h.consecutiveFailures, 2);
    console.log("✓ 3 fallos seguidos: 503; 2 fallos o un éxito al final: 200.");
    // Inglés o vago (respondido sin intentar nada) no corta ni alarga la racha, ni suma a finished.
    writeState({ c: ok(40), a: fail(30), b: fail(20), n: noPudo(10, { status: "needs_details" }), e: noPudo(5, { status: "not_spanish" }) });
    result = await health();
    assert.equal(result.json.last24h.consecutiveFailures, 2);
    assert.equal(result.json.last24h.finished, 1);
    console.log("✓ needs_details y not_spanish no cuentan en la racha ni en finished.");

    // Un cambio corriendo (candado tomado) que empezó hace 25 min está atascado.
    writeState({});
    const started = await originalFetch(`${base}/api/change`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "Cambia el título principal por Hola" })
    });
    assert.equal(started.status, 202);
    const { id } = await started.json();
    result = await health();
    assert.equal(result.status, 200, "un cambio recién empezado no es un atasco");
    assert.equal(result.json.checks.change.running, true);
    assert.equal(result.json.checks.change.id, id);
    // Con el candado tomado el 409 sale sin leer el body (aquí ni siquiera es JSON válido).
    const busy = await originalFetch(`${base}/api/change`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "x".repeat(1000) });
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { success: false, applied: false, code: "CHANGE_IN_PROGRESS", error: "Ya hay un cambio en curso." });
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    state[id].updatedAt = ago(25);
    fs.writeFileSync(stateFile, JSON.stringify(state));
    result = await health();
    assert.equal(result.status, 503, JSON.stringify(result.json));
    assert.ok(result.json.checks.change.seconds >= 25 * 60);
    assert.ok(!JSON.stringify(result.json).includes("Cambia el título"), "health no expone instrucciones");
    console.log("✓ Un cambio corriendo hace 25 min: 503.");

    // El cambio falla (Ollama 500): estado.json y historial.jsonl guardan cuánto tardó.
    releaseModel();
    const done = await waitChange(base, id, auth);
    assert.equal(done.entry.status, "failed");
    assert.ok(JSON.parse(fs.readFileSync(stateFile, "utf8"))[id].finishedAt);
    assert.equal(typeof done.body.seconds, "number");
    const history = fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(history.length, 1);
    assert.deepEqual(Object.keys(history[0]).sort(), ["date", "error", "id", "instruction", "seconds", "status"]);
    assert.equal(history[0].id, id);
    assert.equal(history[0].status, "failed");
    assert.equal(history[0].instruction, "Cambia el título principal por Hola");
    assert.match(history[0].error, /Ollama respondió 500/);
    assert.equal(history[0].seconds, done.body.seconds);
    result = await health();
    assert.equal(result.json.checks.change.running, false);
    assert.equal(result.json.last24h.failed, 1);
    // umask 022 fijada arriba: sin mode explícito saldrían 0644.
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(previewDir, "historial.jsonl")).mode & 0o777, 0o600);
    console.log("✓ Un cambio fallido deja una línea failed con seconds en historial.jsonl (estado e historial en 0600).");

    // Espacio libre en la carpeta del sitio (statfs).
    const disk = (await health()).json.checks.disk;
    assert.equal(typeof disk.freeBytes, "number");
    assert.equal(disk.error === undefined, disk.freeBytes >= 1024 ** 3);
    console.log("✓ checks.disk.freeBytes con el espacio libre del sitio.");

    console.log("\nRESULTADO: PASS");
  } finally {
    global.fetch = originalFetch;
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
