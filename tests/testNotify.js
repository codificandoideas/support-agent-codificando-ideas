// AGENT_NOTIFY_URL: webhook firmado con el resultado de cada cambio. Un servidor http local recibe los avisos; Ollama
// simulado (fetch). Un webhook caído o lento no retrasa ni cambia el cambio: se reintenta una vez y queda notify_failed.
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "notify-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");

const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
const html = heading => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>${heading}</h1></main></body>
</html>`;
fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");

const TOKEN = "token-de-prueba-123456";
const SECRET = "secreto-del-webhook";
Object.assign(process.env, {
  AGENT_SITE_DIR: siteDir,
  AGENT_PREVIEW_DIR: previewDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  OLLAMA_URL: "http://127.0.0.1:1/api/chat",
  OLLAMA_MODEL: "test-model",
  AGENT_TOKEN: TOKEN,
  AGENT_PUBLIC_URL: "https://agente.ejemplo.com",
  AGENT_NOTIFY_SECRET: SECRET,
  // Baja el reintento de 30 s.
  AGENT_NOTIFY_RETRY_MS: "300"
});
delete process.env.AGENT_DIRECT_MODE;
delete process.env.AGENT_PUBLISH_CMD;

// mode: "ok" aplica el título; "nada" no propone cambios y el sitio no cumple ("no se pudo"); "caido" responde 500.
let mode = "ok";
let title = "";
const originalFetch = global.fetch;
const reply = data => ({ ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" });
global.fetch = async (url, options) => {
  if (!String(url).startsWith("http://127.0.0.1:1/")) return originalFetch(url, options);
  if (mode === "caido") return { ok: false, status: 500, text: async () => `{"error":"modelo roto en ${tempRoot}/x"}` };
  const [{ content: prompt }] = JSON.parse(options.body).messages;
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    const changes = mode === "nada" ? [] : [{ file: "index.html", content: html(title) }];
    return reply({ explanation: "Cambio de prueba.", changes, completedTasks: [], limitations: ["agregar secciones no se puede"] });
  }
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente") || prompt.includes("verificador de solicitudes")) {
    return reply({ approved: mode !== "nada", issues: mode === "nada" ? ["falta la sección"] : [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

// Receptor de webhooks. slow: no responde en 15 s (el agente corta a los 10).
const received = [];
let slow = false;
const receiver = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", chunk => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    received.push({ raw, body: JSON.parse(raw), signature: req.headers["x-agente-firma"] });
    if (slow) setTimeout(() => res.end("tarde"), 15000).unref();
    else res.end("ok");
  });
});

const server = require("../agente/server");
const { postChange } = require("./changeResult");
const auth = { Authorization: `Bearer ${TOKEN}` };
let base;

const history = () => fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
const until = async (check, what, ms = 30000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Esperando ${what}: ${JSON.stringify(received.map(r => r.body.event))}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
};
const events = (name, id) => received.filter(r => r.body.event === name && (!id || r.body.id === id));
async function change(heading, expected = 200) {
  title = heading;
  const result = await postChange(base, { instruction: `Cambia el título a ${heading}` }, auth);
  assert.equal(result.status, expected, JSON.stringify(result.body));
  return result.body.id;
}
async function decide(id, action, body = {}) {
  const started = Date.now();
  const response = await originalFetch(`${base}/api/change/${id}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, json: await response.json(), ms: Date.now() - started };
}

async function main() {
  await new Promise(resolve => server.server.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => receiver.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.server.address().port}`;
  const hook = `http://127.0.0.1:${receiver.address().port}/aviso`;

  console.log("\n--- Sin AGENT_NOTIFY_URL ---");
  const quiet = await change("Silencio");
  assert.equal((await decide(quiet, "reject", { reason: "no" })).status, 200);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(received.length, 0);
  console.log("✓ No se manda nada.");

  process.env.AGENT_NOTIFY_URL = hook;

  console.log("\n--- Cambio en vista previa y rechazo ---");
  const pending = await change("Uno");
  await until(() => events("change.pending", pending).length, "change.pending");
  const [{ body: sent }] = events("change.pending", pending);
  assert.equal(sent.reviewUrl, `https://agente.ejemplo.com/review/${pending}`, "el link usa AGENT_PUBLIC_URL");
  assert.equal(sent.previewUrl, `https://agente.ejemplo.com/preview/${pending}/`);
  assert.equal(sent.instruction, "Cambia el título a Uno");
  assert.equal(sent.explanation, "Cambio de prueba.");
  assert.ok(Date.parse(sent.expiresAt) > Date.now());
  assert.ok(Date.parse(sent.at));
  let decision = await decide(pending, "reject", { reason: "No me gusta" });
  assert.equal(decision.status, 200);
  await until(() => events("change.rejected", pending).length, "change.rejected");
  assert.equal(events("change.rejected", pending)[0].body.reason, "No me gusta");
  console.log("✓ change.pending con el link público y change.rejected con el motivo.");

  console.log("\n--- Aprobar con la publicación fallando ---");
  process.env.AGENT_PUBLISH_CMD = `echo "${TOKEN} en ${tempRoot}" >&2; exit 3`;
  const approved = await change("Dos");
  decision = await decide(approved, "approve");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  await until(() => events("change.approved", approved).length && events("publish.failed", approved).length, "change.approved y publish.failed");
  assert.equal(events("change.approved", approved)[0].body.published, false);
  const publishFailed = events("publish.failed", approved)[0].body;
  assert.equal(publishFailed.commit, git("rev-parse", "HEAD"));
  assert.match(publishFailed.error, /código 3/);
  assert.ok(publishFailed.error.length <= 200);
  delete process.env.AGENT_PUBLISH_CMD;
  console.log("✓ change.approved { published: false } y publish.failed sin la salida del comando.");

  console.log("\n--- \"No se pudo\" y error técnico ---");
  mode = "nada";
  await change("Sección nueva", 422);
  await until(() => events("change.not_possible").length, "change.not_possible");
  assert.equal(events("change.not_possible")[0].body.instruction, "Cambia el título a Sección nueva");
  assert.match(events("change.not_possible")[0].body.message, /no propuso cambios/);
  mode = "caido";
  await change("Roto", 500);
  await until(() => events("change.failed").length, "change.failed");
  assert.match(events("change.failed")[0].body.error, /500/);
  mode = "ok";
  console.log("✓ change.not_possible y change.failed.");

  console.log("\n--- Firma y datos privados ---");
  for (const { raw, signature } of received) {
    assert.equal(signature, `sha256=${crypto.createHmac("sha256", SECRET).update(raw).digest("hex")}`);
    assert.ok(!raw.includes(TOKEN), `sin token: ${raw}`);
    assert.ok(!raw.includes(tempRoot), `sin rutas del servidor: ${raw}`);
  }
  assert.ok(received.length >= 6);
  console.log(`✓ ${received.length} avisos firmados con el secreto, sin token ni rutas.`);

  console.log("\n--- Webhook caído (puerto cerrado) ---");
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0, "127.0.0.1", resolve));
  process.env.AGENT_NOTIFY_URL = `http://127.0.0.1:${closed.address().port}/aviso`;
  await new Promise(resolve => closed.close(resolve));
  const down = await change("Tres");
  decision = await decide(down, "reject", { reason: "x" });
  assert.equal(decision.status, 200);
  assert.ok(decision.ms < 3000, `rechazar no espera al webhook (${decision.ms} ms)`);
  await until(() => history().filter(line => line.status === "notify_failed" && line.id === down).length === 2, "notify_failed del puerto cerrado", 10000);
  const failedLines = history().filter(line => line.status === "notify_failed" && line.id === down);
  assert.deepEqual(failedLines.map(line => line.event).sort(), ["change.pending", "change.rejected"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"))[down].status, "rejected");
  console.log("✓ Puerto cerrado: el cambio y el rechazo siguen igual y queda notify_failed.");

  console.log("\n--- Webhook que tarda 15 s ---");
  process.env.AGENT_NOTIFY_URL = hook;
  slow = true;
  const before = received.length;
  const started = Date.now();
  const late = await change("Cuatro");
  decision = await decide(late, "approve");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.ok(decision.ms < 3000, `aprobar no espera al webhook (${decision.ms} ms)`);
  assert.ok(Date.now() - started < 9000, "el cambio y la aprobación no esperan los 10 s del webhook");
  assert.match(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), /<h1>Cuatro<\/h1>/);
  await until(() => history().filter(line => line.status === "notify_failed" && line.id === late).length === 2, "notify_failed del webhook lento", 40000);
  assert.equal(events("change.pending", late).length, 2, "un intento + un reintento");
  assert.equal(events("change.approved", late).length, 2, "un intento + un reintento");
  assert.equal(received.length - before, 4);
  assert.match(history().find(line => line.status === "notify_failed" && line.id === late).error, /10 s/);
  console.log("✓ Webhook lento: no retrasa nada, se reintenta una vez y queda notify_failed.");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = originalFetch;
    server.server.close();
    receiver.closeAllConnections();
    receiver.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
