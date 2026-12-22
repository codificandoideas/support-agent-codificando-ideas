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
// "cumplido": no propone cambios y el verificador dice que el sitio ya cumple (already_satisfied).
const mockedFetch = global.fetch;
global.fetch = async (url, options) => {
  if (mode !== "cumplido" || !String(url).startsWith("http://127.0.0.1:1/")) return mockedFetch(url, options);
  const [{ content: prompt }] = JSON.parse(options.body).messages;
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    return reply({ explanation: "Ya está.", changes: [], completedTasks: [], limitations: [] });
  }
  return reply({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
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
const { waitChange, previewIdOf } = require("./changeResult");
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
  assert.equal(sent.previewUrl, `https://agente.ejemplo.com/preview/${previewIdOf(pending)}/`);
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

  console.log("\n--- ref (ticket), duplicados, code y change.finished ---");
  slow = false;
  const post = async body => {
    const response = await originalFetch(`${base}/api/change`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() };
  };
  const getChange = async id => (await originalFetch(`${base}/api/change/${id}`, { headers: auth })).json();
  for (const ref of ["x".repeat(201), "a\nb", "tab\t", "del\u007f", 42, "", null]) {
    const bad = await post({ instruction: "Cambia el título a X", ref });
    assert.equal(bad.status, 400, JSON.stringify(ref));
    assert.deepEqual(bad.json, { error: "ref debe ser texto de hasta 200 caracteres." });
  }
  title = "Ticket";
  const ticket = (await postChange(base, { instruction: "Cambia el título a Ticket", ref: "T-1" }, auth)).entry;
  assert.equal(ticket.status, "pending");
  assert.equal(ticket.ref, "T-1");
  const again = await post({ instruction: "Cambia el título a Ticket", ref: "T-1" });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { id: ticket.id, statusUrl: `/api/change/${ticket.id}`, duplicate: true });
  await until(() => events("change.pending", ticket.id).length, "change.pending con ref");
  assert.equal(events("change.pending", ticket.id)[0].body.ref, "T-1");
  assert.equal((await decide(ticket.id, "reject", { reason: "otro" })).status, 200);
  await until(() => events("change.rejected", ticket.id).length, "change.rejected con ref");
  assert.equal(events("change.rejected", ticket.id)[0].body.ref, "T-1");
  const retried = await post({ instruction: "Cambia el título a Ticket", ref: "T-1" });
  assert.equal(retried.status, 202, JSON.stringify(retried.json));
  assert.notEqual(retried.json.id, ticket.id);
  assert.equal((await waitChange(base, retried.json.id, auth)).entry.ref, "T-1");
  assert.equal((await decide(retried.json.id, "approve")).status, 200);
  await until(() => events("change.approved", retried.json.id).length, "change.approved con ref");
  assert.equal(events("change.approved", retried.json.id)[0].body.ref, "T-1");
  assert.equal((await post({ instruction: "Cambia el título a Ticket", ref: "T-1" })).json.duplicate, true, "aprobado también es duplicado");
  assert.equal((await getChange(quiet)).ref, null, "sin ref el campo va en null");
  console.log("✓ ref inválido da 400, el reenvío da duplicate, tras rechazar crea otro y ref va en avisos y GET.");

  mode = "nada";
  title = "Nada";
  const notPossible = (await postChange(base, { instruction: "Cambia el título a Nada", ref: "T-2" }, auth)).entry.id;
  await until(() => events("change.not_possible", notPossible).length, "change.not_possible con code");
  assert.equal(events("change.not_possible", notPossible)[0].body.code, "not_satisfied");
  assert.equal(events("change.not_possible", notPossible)[0].body.ref, "T-2");
  const notPossibleAgain = await post({ instruction: "Cambia el título a Nada", ref: "T-2" });
  assert.equal(notPossibleAgain.status, 202, "un not_possible se puede reintentar");
  assert.notEqual(notPossibleAgain.json.id, notPossible);
  await waitChange(base, notPossibleAgain.json.id, auth);
  mode = "caido";
  const broken = (await postChange(base, { instruction: "Cambia el título a Roto", ref: "T-3" }, auth)).entry.id;
  await until(() => events("change.failed", broken).length, "change.failed con code");
  assert.equal(events("change.failed", broken)[0].body.code, "failed");
  assert.equal(events("change.failed", broken)[0].body.ref, "T-3");
  assert.equal((await post({ instruction: "Cambia el título a Roto", ref: "T-3" })).status, 202, "un fallido se repite");
  await until(() => events("change.failed").filter(r => r.body.ref === "T-3").length === 2, "segundo change.failed");
  mode = "cumplido";
  const satisfied = (await postChange(base, { instruction: "Cambia el título a Ticket", ref: "T-4" }, auth)).entry.id;
  await until(() => events("change.finished", satisfied).length, "change.finished");
  const finished = events("change.finished", satisfied)[0].body;
  assert.equal(finished.status, "already_satisfied");
  assert.equal(finished.ref, "T-4");
  assert.equal(finished.instruction, "Cambia el título a Ticket");
  assert.match(finished.message, /ya está cumplida/);
  assert.equal((await post({ instruction: "Cambia el título a Ticket", ref: "T-4" })).json.duplicate, true, "ya cumplido sí es duplicado");
  mode = "ok";
  const stateFile = path.join(previewDir, "estado.json");
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), "muerto-1": { status: "running", instruction: "x", ref: "T-5", updatedAt: new Date().toISOString() } }));
  server.failInterruptedChanges();
  await until(() => events("change.failed", "muerto-1").length, "change.failed interrumpido");
  assert.equal(events("change.failed", "muerto-1")[0].body.code, "interrupted");
  assert.equal(events("change.failed", "muerto-1")[0].body.ref, "T-5");
  console.log("✓ code en change.not_possible/change.failed y change.finished en ya cumplido.");

  console.log("\n--- change.expired con AGENT_PENDING_TTL_MS corto ---");
  // El TTL se lee al cargar el módulo: otro proceso con su propio sitio y previews, para no caducar los de esta prueba.
  const ttlRoot = path.join(tempRoot, "ttl");
  const ttlSite = path.join(ttlRoot, "site");
  const ttlPreviews = path.join(ttlRoot, "previews");
  fs.mkdirSync(ttlSite, { recursive: true });
  fs.mkdirSync(path.join(ttlPreviews, "caduca-1"), { recursive: true });
  execFileSync("git", ["-C", ttlSite, "init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(ttlSite, "index.html"), html("TTL"));
  execFileSync("git", ["-C", ttlSite, "add", "-A"]);
  execFileSync("git", ["-C", ttlSite, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
  fs.writeFileSync(path.join(ttlPreviews, "estado.json"), JSON.stringify({
    "caduca-1": { status: "pending", instruction: "Cambia el título a Caduca", ref: "T-6", updatedAt: new Date().toISOString() }
  }));
  const child = `const s = require(${JSON.stringify(path.join(__dirname, "../agente/server"))});
    setTimeout(() => { s.cleanOrphanPreviews(); s.cleanOrphanPreviews(); setTimeout(() => process.exit(0), 1500); }, 300);`;
  await new Promise((resolve, reject) => require("node:child_process").execFile(process.execPath, ["-e", child], {
    env: { ...process.env, AGENT_SITE_DIR: ttlSite, AGENT_PREVIEW_DIR: ttlPreviews, AGENT_BACKUP_DIR: path.join(ttlRoot, "backups"), AGENT_PENDING_TTL_MS: "100" }
  }, error => error ? reject(error) : resolve()));
  await until(() => events("change.expired", "caduca-1").length, "change.expired");
  assert.equal(events("change.expired", "caduca-1").length, 1, "una sola vez en dos pasadas");
  const expired = events("change.expired", "caduca-1")[0].body;
  assert.equal(expired.ref, "T-6");
  assert.equal(expired.instruction, "Cambia el título a Caduca");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ttlPreviews, "estado.json"), "utf8"))["caduca-1"].status, "expired");
  console.log("✓ change.expired una sola vez al caducar.");

  // AGENT_PENDING_TTL_MS=-5 se ignora (quedan 72 h) con aviso en el log: el pendiente recién creado no caduca.
  fs.writeFileSync(path.join(ttlPreviews, "estado.json"), JSON.stringify({
    "negativo-1": { status: "pending", instruction: "Cambia el título a Negativo", ref: "T-6b", updatedAt: new Date().toISOString() }
  }));
  fs.mkdirSync(path.join(ttlPreviews, "negativo-1"), { recursive: true });
  const negativeLog = await new Promise((resolve, reject) => require("node:child_process").execFile(process.execPath, ["-e", child], {
    env: { ...process.env, AGENT_SITE_DIR: ttlSite, AGENT_PREVIEW_DIR: ttlPreviews, AGENT_BACKUP_DIR: path.join(ttlRoot, "backups"), AGENT_PENDING_TTL_MS: "-5" }
  }, (error, stdout, stderr) => error ? reject(error) : resolve(stderr)));
  assert.match(negativeLog, /AGENT_PENDING_TTL_MS=-5 .*se usa 72 h/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ttlPreviews, "estado.json"), "utf8"))["negativo-1"].status, "pending");
  assert.equal(events("change.expired", "negativo-1").length, 0);
  console.log("✓ AGENT_PENDING_TTL_MS=-5 se ignora con aviso y quedan 72 h.");

  // Sin la variable, el plazo es de 72 h.
  const hoursAgo = hours => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  fs.writeFileSync(path.join(ttlPreviews, "estado.json"), JSON.stringify({
    "horas-71": { status: "pending", instruction: "x", ref: "T-6c", updatedAt: hoursAgo(71) },
    "horas-73": { status: "pending", instruction: "x", ref: "T-6d", updatedAt: hoursAgo(73) }
  }));
  for (const id of ["horas-71", "horas-73"]) fs.mkdirSync(path.join(ttlPreviews, id), { recursive: true });
  await new Promise((resolve, reject) => require("node:child_process").execFile(process.execPath, ["-e", child], {
    env: { ...process.env, AGENT_SITE_DIR: ttlSite, AGENT_PREVIEW_DIR: ttlPreviews, AGENT_BACKUP_DIR: path.join(ttlRoot, "backups"), AGENT_PENDING_TTL_MS: undefined }
  }, error => error ? reject(error) : resolve()));
  const defaultTtl = JSON.parse(fs.readFileSync(path.join(ttlPreviews, "estado.json"), "utf8"));
  assert.equal(defaultTtl["horas-71"].status, "pending");
  assert.equal(defaultTtl["horas-73"].status, "expired");
  console.log("✓ Sin AGENT_PENDING_TTL_MS la vista previa caduca a las 72 h.");

  console.log("\n--- publish.ok y publicación interrumpida al arrancar ---");
  process.env.AGENT_PUBLISH_CMD = "true";
  try {
    title = "Publicado";
    const published = (await postChange(base, { instruction: "Cambia el título a Publicado", ref: "T-7" }, auth)).entry.id;
    assert.equal((await decide(published, "approve")).json.published, true);
    await until(() => events("publish.ok", published).length, "publish.ok");
    const ok = events("publish.ok", published)[0].body;
    assert.equal(ok.ref, "T-7");
    assert.equal(ok.commit, git("rev-parse", "HEAD"));
    assert.equal(events("change.approved", published)[0].body.published, true);
  } finally {
    delete process.env.AGENT_PUBLISH_CMD;
  }
  const cutAt = "2026-01-01T00:00:00.000Z";
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), "cortada-1": {
    status: "approved", instruction: "x", ref: "T-8", updatedAt: cutAt,
    publish: { ok: false, error: "Publicación interrumpida", at: cutAt, commit: "abc123" }
  } }));
  assert.deepEqual(server.notifyInterruptedPublishes(), ["cortada-1"]);
  assert.deepEqual(server.notifyInterruptedPublishes(), [], "el segundo arranque no repite");
  await until(() => events("publish.failed", "cortada-1").length && events("change.approved", "cortada-1").length, "avisos de publicación interrumpida");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(events("change.approved", "cortada-1").length, 1);
  assert.deepEqual(events("change.approved", "cortada-1")[0].body, { ...events("change.approved", "cortada-1")[0].body, ref: "T-8", published: false });
  assert.equal(events("publish.failed", "cortada-1").length, 1);
  const cut = events("publish.failed", "cortada-1")[0].body;
  assert.equal(cut.code, "publish_interrupted");
  assert.equal(cut.ref, "T-8");
  assert.equal(cut.commit, "abc123");
  assert.equal(cut.error, "Publicación interrumpida");
  const cutEntry = JSON.parse(fs.readFileSync(stateFile, "utf8"))["cortada-1"];
  assert.equal(cutEntry.updatedAt, cutAt, "writeState, no saveState");
  assert.equal(cutEntry.publish.notified, true);
  console.log("✓ publish.ok con ref y commit; la publicación interrumpida se avisa una sola vez al arrancar.");

  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(stateFile, "utf8")), "reintento-1": {
    status: "approved", instruction: "x", ref: "T-9", updatedAt: cutAt,
    publish: { ok: false, error: "Publicación interrumpida", at: cutAt, commit: "def456", retry: true }
  } }));
  assert.deepEqual(server.notifyInterruptedPublishes(), ["reintento-1"]);
  await until(() => events("publish.failed", "reintento-1").length, "publish.failed del reintento cortado");
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(events("publish.failed", "reintento-1")[0].body.code, "publish_interrupted");
  assert.equal(events("change.approved", "reintento-1").length, 0, "el reintento no repite change.approved");
  console.log("✓ Un reintento de publicación cortado avisa publish.failed pero no repite change.approved.");

  console.log("\n--- change.approve_failed y change.pending rebasado ---");
  title = "Aprobar";
  const toApprove = (await postChange(base, { instruction: "Cambia el título a Aprobar", ref: "T-10" }, auth)).entry.id;
  fs.writeFileSync(path.join(siteDir, "suelto.txt"), "sin commit");
  const dirty = await decide(toApprove, "approve");
  assert.equal(dirty.status, 409);
  await until(() => events("change.approve_failed", toApprove).length, "change.approve_failed");
  const failedApprove = events("change.approve_failed", toApprove)[0].body;
  assert.equal(failedApprove.code, "site_uncommitted");
  assert.equal(failedApprove.ref, "T-10");
  assert.equal(failedApprove.message, dirty.json.error);
  assert.equal((await (await originalFetch(`${base}/api/change/${toApprove}`)).json()).status, "pending", "sigue pendiente");
  fs.rmSync(path.join(siteDir, "suelto.txt"));
  // main avanza en otro archivo: aprobar rebasa la vista previa y la reenvía para revisar.
  fs.writeFileSync(path.join(siteDir, "otro.html"), html("Otro"));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "otro");
  const pendingBefore = events("change.pending", toApprove).length;
  const rebased = await decide(toApprove, "approve");
  assert.equal(rebased.status, 409);
  assert.match(rebased.json.error, /revísala/);
  await until(() => events("change.pending", toApprove).length > pendingBefore, "change.pending rebasado");
  const renewed = events("change.pending", toApprove).at(-1).body;
  assert.equal(renewed.rebased, true);
  assert.equal(renewed.ref, "T-10");
  assert.equal(renewed.reviewUrl, `https://agente.ejemplo.com/review/${toApprove}`);
  assert.equal(renewed.previewUrl, `https://agente.ejemplo.com/preview/${previewIdOf(toApprove)}/`);
  assert.ok(Date.parse(renewed.expiresAt) > Date.now());
  assert.equal(events("change.approve_failed", toApprove).length, 1, "SITE_REBASED no es approve_failed");
  assert.equal((await decide(toApprove, "approve")).status, 200);
  console.log("✓ approve_failed con site_uncommitted deja el cambio pendiente; SITE_REBASED reenvía change.pending con rebased.");

  assert.equal((await decide(toApprove, "approve")).status, 409, "ya aprobado");
  assert.equal(events("change.approve_failed", toApprove).length, 1, "ya decidido no es approve_failed");
  title = "Choque";
  const clash = (await postChange(base, { instruction: "Cambia el título a Choque", ref: "T-11" }, auth)).entry.id;
  // main toca el mismo archivo que el cambio: no se puede rebasar.
  fs.writeFileSync(path.join(siteDir, "index.html"), html("Main"));
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "main");
  const clashed = await decide(clash, "approve");
  assert.equal(clashed.status, 409);
  await until(() => events("change.approve_failed", clash).length, "change.approve_failed site_changed");
  assert.equal(events("change.approve_failed", clash)[0].body.code, "site_changed");
  assert.equal(events("change.approve_failed", clash)[0].body.ref, "T-11");
  console.log("✓ site_changed avisa approve_failed; aprobar un cambio ya decidido no.");

  {
    console.log("\n--- Ollama apagado y disco lleno ---");
    // Ollama de verdad apagado: un puerto que se abrió y se cerró (ECONNREFUSED real, sin mock de la respuesta).
    const closedPort = http.createServer();
    await new Promise(resolve => closedPort.listen(0, "127.0.0.1", resolve));
    const closedUrl = `http://127.0.0.1:${closedPort.address().port}/api/chat`;
    await new Promise(resolve => closedPort.close(resolve));
    let diskFull = false;
    const beforeDown = global.fetch;
    global.fetch = (url, options) => {
      if (!String(url).startsWith("http://127.0.0.1:1/")) return beforeDown(url, options);
      if (mode === "lleno") diskFull = true;
      return mode === "apagado" ? originalFetch(closedUrl, options) : beforeDown(url, options);
    };
    mode = "apagado";
    const startedDown = Date.now();
    const down = (await postChange(base, { instruction: "Cambia el título a Apagado", ref: "T-12" }, auth)).entry.id;
    await until(() => events("change.failed", down).length, "change.failed OLLAMA_DOWN");
    assert.equal(events("change.failed", down)[0].body.code, "OLLAMA_DOWN");
    assert.match(events("change.failed", down)[0].body.error, /no está disponible/);
    assert.ok(Date.now() - startedDown < 10000, "sin reintentos ni esperas");
    console.log("✓ Ollama apagado: change.failed con code OLLAMA_DOWN.");

    // El disco se llena con el modelo ya en marcha: falla el saveState "pending" de changeInBranch y también el final.
    const realWrite = fs.writeFileSync;
    fs.writeFileSync = (file, ...rest) => {
      if (diskFull && String(file).endsWith("estado.json.tmp")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return realWrite(file, ...rest);
    };
    mode = "lleno";
    title = "Lleno";
    try {
      // Sin postChange: el estado queda en running (nunca se guardó el final) y waitChange esperaría para siempre.
      const full = (await post({ instruction: "Cambia el título a Lleno", ref: "T-13" })).json.id;
      await until(() => events("change.failed", full).length, "change.failed DISK_FULL");
      await new Promise(resolve => setTimeout(resolve, 300));
      const failed = events("change.failed", full);
      assert.equal(failed.length, 1, "un solo evento final aunque el saveState final también falle");
      assert.equal(failed[0].body.code, "DISK_FULL");
      assert.equal(failed[0].body.ref, "T-13");
      assert.equal(events("change.pending", full).length, 0);
    } finally {
      fs.writeFileSync = realWrite;
      global.fetch = beforeDown;
      mode = "ok";
    }
    // El fallo de Ollama apagado (saveState final sano) tampoco tuvo un segundo change.failed.
    assert.equal(events("change.failed", down).length, 1);
    console.log("✓ Disco lleno a mitad del cambio: un solo change.failed con code DISK_FULL.");
  }

  {
    console.log("\n--- Disco lleno solo al guardar el final y Ollama caído al verificar ---");
    // Solo falla el saveState final (el que trae finishedAt): el aviso not_possible ya salió y el estado queda "running".
    const realWrite = fs.writeFileSync;
    fs.writeFileSync = (file, content, ...rest) => {
      if (String(file).endsWith("estado.json.tmp") && Object.values(JSON.parse(content)).some(entry => entry.ref === "T-14" && entry.finishedAt)) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return realWrite(file, content, ...rest);
    };
    mode = "nada";
    let stuck;
    try {
      stuck = (await post({ instruction: "Agrega una sección", ref: "T-14" })).json.id;
      await until(() => events("change.failed", stuck).length, "change.failed DISK_FULL del saveState final");
    } finally {
      fs.writeFileSync = realWrite;
      mode = "ok";
    }
    assert.equal(events("change.not_possible", stuck).length, 1);
    const [{ body: full }] = events("change.failed", stuck);
    assert.equal(full.code, "DISK_FULL");
    assert.equal(full.error, "Sin espacio en disco.");
    assert.equal(full.ref, "T-14");
    // El "running" atascado no bloquea el ticket: reenviarlo arranca un cambio nuevo.
    title = "Otra vez";
    const again = await post({ instruction: "Cambia el título a Otra vez", ref: "T-14" });
    assert.equal(again.status, 202, JSON.stringify(again.json));
    assert.notEqual(again.json.id, stuck);
    await until(() => events("change.pending", again.json.id).length, "change.pending del reenvío");
    console.log("✓ ENOSPC en el saveState final: change.failed DISK_FULL y el ref queda libre.");

    // Ollama se cae con el cambio ya aplicado (en la verificación): el envoltorio de performChange conserva OLLAMA_DOWN.
    const closedPort = http.createServer();
    await new Promise(resolve => closedPort.listen(0, "127.0.0.1", resolve));
    const closedUrl = `http://127.0.0.1:${closedPort.address().port}/api/chat`;
    await new Promise(resolve => closedPort.close(resolve));
    const beforeVerify = global.fetch;
    global.fetch = (url, options) => {
      if (String(url).startsWith("http://127.0.0.1:1/") && /verificador/.test(JSON.parse(options.body).messages[0].content)) return originalFetch(closedUrl, options);
      return beforeVerify(url, options);
    };
    title = "Verificando";
    try {
      const down = (await post({ instruction: "Cambia el título a Verificando", ref: "T-15" })).json.id;
      await until(() => events("change.failed", down).length, "change.failed OLLAMA_DOWN al verificar");
      const [{ body: failed }] = events("change.failed", down);
      assert.equal(failed.code, "OLLAMA_DOWN");
      assert.match(failed.error, /Se restauraron los archivos originales/);
    } finally {
      global.fetch = beforeVerify;
    }
    console.log("✓ Ollama caído al verificar: change.failed conserva OLLAMA_DOWN.");
  }

  {
    console.log("\n--- Tickets de correo: limpieza, inglés y pedido vago ---");
    const post = async body => {
      const response = await originalFetch(`${base}/api/change`, { method: "POST", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(body) });
      return { status: response.status, json: await response.json() };
    };
    const stateFile = path.join(previewDir, "estado.json");
    const quote = "El lun, 1 dic 2025 a las 10:00, X escribió:\n";
    const email = `Hola Ana,\n\nCambia el título a Correo\n\nSaludos,\nJuan Pérez\n\n${quote}> Cambia el título a Viejo\n> Gracias`;
    title = "Correo";
    const mail = (await postChange(base, { instruction: email, ref: "T-20" }, auth)).entry;
    assert.equal(mail.status, "pending");
    assert.equal(mail.instruction, "Cambia el título a Correo");
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"))[mail.id];
    assert.equal(saved.instruction, "Cambia el título a Correo");
    assert.equal(saved.rawInstruction, email);
    await until(() => events("change.pending", mail.id).length, "change.pending del correo");
    assert.equal(events("change.pending", mail.id)[0].body.instruction, "Cambia el título a Correo");
    assert.equal((await decide(mail.id, "reject", { reason: "prueba" })).status, 200);
    console.log("✓ Correo completo: el estado guarda rawInstruction y el pedido limpio; el aviso lleva el limpio.");

    title = "Hilo";
    const thread = len => `Cambia el título a Hilo\n\n${quote}${"> texto citado del hilo anterior\n".repeat(400)}`.slice(0, len);
    const longThread = await postChange(base, { instruction: thread(5000) }, auth);
    assert.equal(longThread.status, 200, JSON.stringify(longThread.body));
    assert.equal(longThread.entry.instruction, "Cambia el título a Hilo");
    assert.equal((await decide(longThread.entry.id, "reject", { reason: "prueba" })).status, 200);
    const tooLong = await post({ instruction: thread(11000) });
    assert.equal(thread(11000).length, 11000);
    assert.equal(tooLong.status, 400);
    assert.deepEqual(tooLong.json, { error: "Envía una instrucción de texto de hasta 3000 caracteres." });
    console.log("✓ Hilo de 5000 caracteres con pedido de 1 línea pasa; 11000 crudos dan el 400 de siempre.");

    let modelCalls = 0;
    const beforeTicket = global.fetch;
    global.fetch = (url, options) => {
      if (String(url).startsWith("http://127.0.0.1:1/")) modelCalls++;
      return beforeTicket(url, options);
    };
    try {
      // En variables: testTicket.js lee los literales `instruction: "..."` como pedidos que deben pasar sin cambios.
      const englishText = "Change the phone number only on the contact page to 555-1234";
      const vagueText = "Hola,\n\nmejora la portada\n\nGracias";
      const english = await post({ instruction: englishText, ref: "T-21" });
      assert.equal(english.status, 202, JSON.stringify(english.json));
      // El candado sigue libre: otro pedido entra enseguida (con el candado tomado sería 409).
      title = "Libre";
      const free = await post({ instruction: "Cambia el título a Libre" });
      assert.equal(free.status, 202, "el pedido en inglés no tomó el candado");
      const englishEntry = await getChange(english.json.id);
      assert.equal(englishEntry.status, "finished");
      assert.equal(englishEntry.result.status, "not_spanish");
      assert.equal(englishEntry.result.message, "Escribe el pedido en español, por favor.");
      await until(() => events("change.not_possible", english.json.id).length, "change.not_possible not_spanish");
      const notSpanish = events("change.not_possible", english.json.id)[0].body;
      assert.equal(notSpanish.code, "not_spanish");
      assert.equal(notSpanish.ref, "T-21");
      assert.equal(notSpanish.message, "Escribe el pedido en español, por favor.");
      assert.ok(!history().some(line => line.id === english.json.id), "no cuenta como fallo");
      await waitChange(base, free.json.id, auth);
      assert.equal((await decide(free.json.id, "reject", { reason: "prueba" })).status, 200);
      // La nota del adjunto saltado también va en not_spanish (estado y aviso).
      const englishPdf = await post({ instruction: englishText, images: [{ name: "factura.pdf", base64: Buffer.from("%PDF-1.4\n").toString("base64") }] });
      await until(() => events("change.not_possible", englishPdf.json.id).length, "change.not_possible not_spanish con PDF");
      assert.match(events("change.not_possible", englishPdf.json.id)[0].body.limitations[0], /^El adjunto factura\.pdf no se usó/);
      assert.match((await getChange(englishPdf.json.id)).result.limitations[0], /^El adjunto factura\.pdf no se usó/);
      const callsBefore = modelCalls;

      const vague = await post({ instruction: vagueText, ref: "T-22" });
      assert.equal(vague.status, 202, JSON.stringify(vague.json));
      await until(() => events("change.needs_details", vague.json.id).length, "change.needs_details");
      const details = events("change.needs_details", vague.json.id)[0].body;
      assert.equal(details.ref, "T-22");
      assert.equal(details.instruction, "mejora la portada");
      assert.match(details.message, /Necesitamos más detalles/);
      assert.match(details.example, /Bienvenidos a Casa Ana/);
      assert.equal(modelCalls, callsBefore, "el pedido vago no llama al modelo");
      // Cambiar algo sin decir qué ni a qué: antes gemma inventaba el cambio.
      const noTargetText = "Necesito cambiar una palabra"; // en variable: testTicket exige que los instruction: "..." no sean vagos
      const noTarget = await post({ instruction: noTargetText });
      await until(() => events("change.needs_details", noTarget.json.id).length, "change.needs_details sin qué ni a qué");
      assert.equal(modelCalls, callsBefore, "\"Necesito cambiar una palabra\" no llama al modelo");
      const vagueEntry = await getChange(vague.json.id);
      assert.equal(vagueEntry.result.status, "needs_details");
      assert.equal(vagueEntry.result.example, details.example);
      assert.ok(!history().some(line => line.id === vague.json.id), "no cuenta como fallo");
      title = "Concreto";
      const better = await post({ instruction: "Cambia el título a Concreto", ref: "T-22" });
      assert.equal(better.status, 202, JSON.stringify(better.json));
      assert.notEqual(better.json.id, vague.json.id, "el mismo ref con un pedido concreto crea otro cambio");
      await until(() => events("change.pending", better.json.id).length, "change.pending del pedido concreto");
      const pendingBody = events("change.pending", better.json.id)[0].body;
      assert.deepEqual(pendingBody.limitations, ["agregar secciones no se puede"]);
      assert.ok(Array.isArray(pendingBody.completedTasks));
      const betterEntry = await getChange(better.json.id);
      assert.deepEqual(betterEntry.limitations, pendingBody.limitations);
      assert.deepEqual(betterEntry.completedTasks, betterEntry.result.completedTasks);
      assert.deepEqual(betterEntry.result.limitations, pendingBody.limitations, "siguen también en result");
      const publicEntry = await (await originalFetch(`${base}/api/change/${better.json.id}`)).json();
      assert.deepEqual(publicEntry.limitations, pendingBody.limitations, "sin contraseña también se ven");
      assert.equal((await decide(better.json.id, "reject", { reason: "prueba" })).status, 200);
      console.log("✓ limitations y completedTasks llegan en change.pending y en GET /api/change/:id.");

      // Un PDF falso más una imagen válida: la nota del PDF llega en el webhook change.pending.
      title = "Adjunto";
      const validPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]).toString("base64");
      const withPdf = await post({ instruction: "Cambia el título a Adjunto", images: [{ name: "factura.pdf", base64: Buffer.from("%PDF-1.4\n%falso\n").toString("base64") }, { name: "logo.png", base64: validPng }] });
      assert.equal(withPdf.status, 202, JSON.stringify(withPdf.json));
      await until(() => events("change.pending", withPdf.json.id).length, "change.pending con PDF saltado");
      assert.equal(events("change.pending", withPdf.json.id)[0].body.limitations[0], "El adjunto factura.pdf no se usó: solo se aceptan imágenes (PNG, JPG, GIF, WebP, AVIF, ICO o SVG) de hasta 2 MB.");
      assert.equal((await decide(withPdf.json.id, "reject", { reason: "prueba" })).status, 200);
      console.log("✓ La nota del PDF saltado llega en el webhook change.pending.");

      // Pedido mixto: el modelo recibe solo la parte posible. Con comillas invertidas: testTicket.js exige que sus literales no se separen.
      const mixedText = `Cambia el teléfono a 555-4321 y agrega una sección de testimonios`;
      const plans = [];
      const beforeMixed = global.fetch;
      global.fetch = (url, options) => {
        const prompt = String(url).startsWith("http://127.0.0.1:1/") && JSON.parse(options.body).messages.map(message => message.content).join("\n");
        if (prompt && prompt.includes("agente de mantenimiento web")) plans.push(prompt);
        return beforeMixed(url, options);
      };
      title = "Mixto";
      let mixed;
      try {
        mixed = await post({ instruction: mixedText });
        await until(() => events("change.pending", mixed.json.id).length, "change.pending del pedido mixto");
      } finally {
        global.fetch = beforeMixed;
      }
      assert.ok(plans.length && plans.every(prompt => prompt.includes("Cambia el teléfono a 555-4321") && !prompt.includes("testimonios")), "el modelo solo ve la parte posible");
      const mixedNote = 'No se hizo: "agrega una sección de testimonios". El agente solo edita lo que ya existe; agregar secciones o bloques nuevos no se puede.';
      const mixedPending = events("change.pending", mixed.json.id)[0].body;
      assert.equal(mixedPending.instruction, mixedText);
      assert.equal(mixedPending.limitations[0], mixedNote);
      const mixedEntry = await getChange(mixed.json.id);
      assert.equal(mixedEntry.instruction, mixedText);
      assert.equal(mixedEntry.limitations[0], mixedNote);
      assert.equal((await decide(mixed.json.id, "reject", { reason: "prueba" })).status, 200);
      console.log("✓ Pedido mixto: el modelo recibe solo el teléfono; GET y change.pending llevan el pedido completo y la limitación.");
    } finally {
      global.fetch = beforeTicket;
    }
    console.log("✓ Inglés: not_spanish sin candado ni fallo; vago: change.needs_details con example y el mismo ref crea otro id.");
  }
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
