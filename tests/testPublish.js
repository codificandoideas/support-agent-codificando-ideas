// AGENT_PUBLISH_CMD: al aprobar, el agente sube main al hosting. Sin la variable todo sigue igual (published=null);
// si el comando falla o se pasa del tiempo, la aprobación queda hecha (200, published=false) y se anota; POST /api/publish
// reintenta; /api/health lo muestra sin dar 503. Ollama simulado (fetch).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "publish-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
const out = path.join(tempRoot, "publicado.txt");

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
Object.assign(process.env, {
  AGENT_SITE_DIR: siteDir,
  AGENT_PREVIEW_DIR: previewDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  OLLAMA_URL: "http://127.0.0.1:1/api/chat",
  OLLAMA_MODEL: "test-model",
  AGENT_TOKEN: TOKEN,
  // Baja el límite de 10 min para probar el corte con sleep.
  AGENT_PUBLISH_TIMEOUT_MS: "2000",
  OUT: out
});
delete process.env.AGENT_DIRECT_MODE;
delete process.env.AGENT_PUBLISH_CMD;

let title = "";
const originalFetch = global.fetch;
const reply = data => ({ ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" });
const notices = [];
global.fetch = async (url, options) => {
  if (url === "http://127.0.0.1:1/aviso") return notices.push(JSON.parse(options.body)), { ok: true, status: 200 };
  if (!String(url).startsWith("http://127.0.0.1:1/")) return originalFetch(url, options);
  if (String(url).endsWith("/api/tags")) return { ok: true, status: 200, json: async () => ({ models: [{ name: "test-model" }] }) };
  const [{ content: prompt }] = JSON.parse(options.body).messages;
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    return reply({ explanation: "Cambio de prueba.", changes: [{ file: "index.html", content: html(title) }], completedTasks: [], limitations: [] });
  }
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) return reply({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const server = require("../agente/server");
const { postChange } = require("./changeResult");
const auth = { Authorization: `Bearer ${TOKEN}` };
let base;

async function approved(heading, beforeApproving = () => {}) {
  title = heading;
  const result = await postChange(base, { instruction: `Cambia el título a ${heading}` }, auth);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { id } = result.body;
  beforeApproving();
  const response = await originalFetch(`${base}/api/change/${id}/approve`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  return { id, status: response.status, json: await response.json() };
}
const state = () => JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"));
const history = () => fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
const health = async () => {
  const response = await originalFetch(`${base}/api/health`, { headers: auth });
  return { status: response.status, json: await response.json() };
};
const publishAgain = async (headers = auth) => {
  const response = await originalFetch(`${base}/api/publish`, { method: "POST", headers });
  return { status: response.status, json: await response.json() };
};

async function main() {
  await new Promise(resolve => server.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.server.address().port}`;

  console.log("\n--- Sin AGENT_PUBLISH_CMD ---");
  let decision = await approved("Uno");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.status, "approved");
  assert.equal(decision.json.published, null);
  assert.match(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), /<h1>Uno<\/h1>/);
  assert.equal(state()[decision.id].publish, undefined);
  assert.equal((await publishAgain()).status, 400);
  assert.deepEqual((await health()).json.checks.publish, { configured: false, pilot: "modo piloto: no publica", lastOk: null, lastAt: null });
  const view = async id => (await originalFetch(`${base}/api/change/${id}`)).json();
  assert.equal((await view(decision.id)).publishes, false, "la página de revisión sabe que es piloto");
  console.log("✓ Aprobar sigue igual (published=null), /api/publish da 400 y la revisión recibe publishes=false.");

  console.log("\n--- Comando que funciona ---");
  process.env.AGENT_PUBLISH_CMD = 'echo "$AGENT_COMMIT" > "$OUT"; echo "id=$AGENT_CHANGE_ID"';
  decision = await approved("Dos");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.published, true);
  assert.equal(fs.readFileSync(out, "utf8").trim(), git("rev-parse", "HEAD"), "el comando recibe el commit aprobado de main");
  const saved = state()[decision.id].publish;
  assert.equal(saved.ok, true);
  assert.equal(saved.output, `id=${decision.id}`);
  assert.ok(Date.parse(saved.at));
  assert.equal((await view(decision.id)).publishes, true);
  console.log("✓ Corre en el sitio con AGENT_COMMIT y AGENT_CHANGE_ID: published=true (publishes=true).");

  console.log("\n--- historial.jsonl no escribible ---");
  const historyFile = path.join(previewDir, "historial.jsonl");
  // Justo antes de aprobar: la limpieza al pedir un cambio borra toda carpeta desconocida de previews.
  decision = await approved("Sin historial", () => {
    fs.renameSync(historyFile, `${historyFile}.bueno`);
    fs.mkdirSync(historyFile);
    process.env.AGENT_NOTIFY_URL = "http://127.0.0.1:1/aviso";
  });
  await new Promise(resolve => setImmediate(resolve));
  delete process.env.AGENT_NOTIFY_URL;
  fs.rmdirSync(historyFile);
  fs.renameSync(`${historyFile}.bueno`, historyFile);
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.published, true);
  assert.equal(fs.readFileSync(out, "utf8").trim(), git("rev-parse", "HEAD"));
  assert.ok(["publish.ok", "change.approved"].every(event => notices.some(notice => notice.event === event && notice.id === decision.id)), JSON.stringify(notices));
  assert.equal(git("branch", "--list", "cambio/*"), "", "la vista previa se limpia");
  console.log("✓ Sin poder anotar el historial, aprobar da 200, publica y avisa.");

  const rmSync = fs.rmSync;
  decision = await approved("Vista fija", () => {
    fs.rmSync = (target, ...rest) => { if (path.dirname(target) === previewDir) throw new Error("EACCES simulado"); return rmSync(target, ...rest); };
  }).finally(() => { fs.rmSync = rmSync; });
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.published, true, "una vista previa que no se puede borrar no impide publicar");
  console.log("✓ Sin poder borrar la vista previa, aprobar da 200 y publica.");

  console.log("\n--- Comando que falla ---");
  process.env.AGENT_PUBLISH_CMD = "echo 'host caído' >&2; exit 3";
  decision = await approved("Tres");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.status, "approved");
  assert.equal(decision.json.published, false);
  assert.match(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), /<h1>Tres<\/h1>/, "main sí avanzó");
  const commit = git("rev-parse", "HEAD");
  const failed = state()[decision.id];
  assert.equal(failed.status, "approved");
  assert.equal(failed.publish.ok, false);
  assert.match(failed.publish.error, /código 3/);
  assert.equal(failed.publish.output, "host caído");
  assert.deepEqual(history().at(-1), { date: failed.publish.at, status: "publish_failed", id: decision.id, commit, error: failed.publish.error });
  let report = await health();
  assert.equal(report.status, 200, JSON.stringify(report.json));
  assert.equal(report.json.checks.publish.configured, true);
  assert.equal(report.json.checks.publish.lastOk, false);
  assert.equal(report.json.checks.publish.lastAt, failed.publish.at);
  assert.match(report.json.checks.publish.lastError, /código 3/);
  assert.ok(!JSON.stringify(report.json).includes("host caído"), "health no expone la salida del comando");
  console.log("✓ Falla: 200 con published=false, main avanzó, publish.ok=false, publish_failed en el historial y health en 200.");

  console.log("\n--- Comando que se cuelga ---");
  process.env.AGENT_PUBLISH_CMD = "sleep 30";
  const started = Date.now();
  decision = await approved("Cuatro");
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal(decision.json.published, false);
  assert.ok(Date.now() - started < 20000, "no espera los 30 s del sleep");
  assert.match(state()[decision.id].publish.error, /tardó más de 2 s/);
  console.log("✓ Pasado el límite se corta el proceso: published=false.");

  console.log("\n--- Reintento con POST /api/publish ---");
  assert.equal((await publishAgain({})).status, 401);
  process.env.AGENT_PUBLISH_CMD = 'echo "$AGENT_COMMIT" > "$OUT"';
  const retry = await publishAgain();
  assert.equal(retry.status, 200, JSON.stringify(retry.json));
  assert.equal(retry.json.published, true);
  assert.equal(fs.readFileSync(out, "utf8").trim(), git("rev-parse", "HEAD"));
  assert.equal(state()[decision.id].publish.ok, true, "el reintento se anota en el último aprobado");
  report = await health();
  assert.equal(report.status, 200);
  assert.equal(report.json.checks.publish.lastOk, true);
  assert.equal(report.json.checks.publish.lastError, undefined);
  console.log("✓ Sin contraseña 401; con ella reintenta y queda publish.ok=true.");

  console.log("\n--- Proceso en segundo plano que hereda la salida ---");
  process.env.AGENT_PUBLISH_CMD = "sleep 30 & echo listo";
  const bgStarted = Date.now();
  const background = await publishAgain();
  assert.equal(background.status, 200, JSON.stringify(background.json));
  assert.equal(background.json.output, "listo");
  assert.ok(Date.now() - bgStarted < 1500, "no espera al sleep ni al corte de 2 s");
  console.log("✓ Un hijo en segundo plano no cuelga la publicación.");

  console.log("\n--- Secretos fuera del comando y marca previa en estado.json ---");
  process.env.AGENT_NOTIFY_SECRET = "secreto-del-webhook";
  process.env.AGENT_PUBLISH_CMD = 'echo "t=${AGENT_TOKEN:-} s=${AGENT_NOTIFY_SECRET:-}"; cp "$AGENT_PREVIEW_DIR/estado.json" "$OUT"';
  const secrets = await publishAgain();
  delete process.env.AGENT_NOTIFY_SECRET;
  assert.equal(secrets.json.output, "t= s=", "el comando no ve AGENT_TOKEN ni AGENT_NOTIFY_SECRET");
  const during = JSON.parse(fs.readFileSync(out, "utf8"))[decision.id].publish;
  assert.equal(during.ok, false);
  assert.equal(during.error, "Publicación interrumpida");
  assert.equal(state()[decision.id].publish.ok, true, "al terminar se sobrescribe");
  console.log("✓ Sin AGENT_TOKEN ni AGENT_NOTIFY_SECRET; mientras corre, estado.json dice 'Publicación interrumpida'.");

  console.log("\n--- POST /api/publish con el sitio sin commit o con HEAD separado ---");
  fs.writeFileSync(path.join(siteDir, "a-mano.html"), "x");
  let refused = await publishAgain();
  fs.rmSync(path.join(siteDir, "a-mano.html"));
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.match(refused.json.error, /sin commit/);
  git("checkout", "-q", "--detach");
  refused = await publishAgain();
  git("checkout", "-q", "main");
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.match(refused.json.error, /HEAD separado/);
  console.log("✓ 409 sin correr el comando.");

  console.log("\n--- Health durante una publicación y git roto en /api/publish ---");
  process.env.AGENT_PUBLISH_CMD = "sleep 1";
  const slow = publishAgain();
  await new Promise(resolve => setTimeout(resolve, 400));
  const midway = (await health()).json.checks.publish;
  assert.equal(midway.running, true);
  assert.notEqual(midway.lastError, "Publicación interrumpida", "el marcador de la que corre no cuenta como fallo");
  assert.equal((await slow).status, 200);
  // Índice corrupto: git status sale con 128; no debe llegar como código HTTP.
  const indexFile = path.join(siteDir, ".git", "index");
  const savedIndex = fs.readFileSync(indexFile);
  fs.writeFileSync(indexFile, "roto");
  const broken = await publishAgain();
  fs.writeFileSync(indexFile, savedIndex);
  assert.equal(broken.status, 500, JSON.stringify(broken.json));
  console.log("✓ Health marca running sin dar la publicación por fallida; git roto da 500.");

  console.log("\n--- SIGKILL entre el merge y el guardado de la aprobación ---");
  const killedAfterMerge = async (heading, publishCmd) => {
    process.env.AGENT_PUBLISH_CMD = "";
    title = heading;
    const { id } = (await postChange(base, { instruction: `Cambia el título a ${heading}`, ref: `T-${heading}` }, auth)).body;
    title = `${heading} sin decidir`;
    const other = (await postChange(base, { instruction: `Cambia el título a ${heading} sin decidir` }, auth)).body.id;
    const tip = git("rev-parse", `cambio/${id}`);
    // Un git que mata al agente (su padre) justo al terminar el merge; el servidor corre aparte sobre el mismo sitio.
    const killerBin = path.join(tempRoot, `bin-${heading}`);
    fs.mkdirSync(killerBin);
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(killerBin, "git"), `#!/bin/sh\n"${realGit}" "$@"\ncode=$?\ncase "$*" in *"merge --ff-only"*) kill -9 $PPID;; esac\nexit $code\n`, { mode: 0o755 });
    const run = async PATH => {
      const probe = require("node:net").createServer();
      await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
      const port = probe.address().port;
      await new Promise(resolve => probe.close(resolve));
      const child = require("node:child_process").spawn(process.execPath, [path.join(__dirname, "../agente/server.js")], {
        env: { ...process.env, PATH, AGENT_PORT: String(port), AGENT_PUBLISH_CMD: publishCmd }, stdio: ["ignore", "pipe", "inherit"]
      });
      const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve(signal)));
      await new Promise((resolve, reject) => {
        child.stdout.on("data", chunk => { if (String(chunk).includes("activo en")) resolve(); });
        child.on("exit", () => reject(new Error("el servidor hijo terminó antes de escuchar")));
      });
      return { child, exited, url: `http://127.0.0.1:${port}` };
    };
    const first = await run(`${killerBin}:${process.env.PATH}`);
    await originalFetch(`${first.url}/api/change/${id}/approve`, { method: "POST" }).catch(() => {});
    assert.equal(await first.exited, "SIGKILL");
    assert.equal(git("rev-parse", "HEAD"), tip, "el merge entró");
    const stateFile = path.join(previewDir, "estado.json");
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8"))[id].status, "pending", "y el estado no lo sabe");

    const second = await run(process.env.PATH);
    try {
      const after = await (await originalFetch(`${second.url}/api/change/${id}`)).json();
      assert.equal(after.status, "approved");
      assert.equal(after.published, publishCmd ? false : null, "nadie lo subió al hosting");
      assert.equal((await originalFetch(`${second.url}/api/change/${id}/reject`, { method: "POST" })).status, 409, "ya no se puede rechazar lo que está en main");
      assert.equal((await (await originalFetch(`${second.url}/api/change/${other}`)).json()).status, "pending", "el que no se unió sigue pendiente");
      const line = fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").map(text => JSON.parse(text)).filter(item => item.id === id);
      assert.equal(line.length, 1);
      assert.equal(line[0].status, "approved");
      assert.equal(line[0].commit, tip);
      assert.equal(git("branch", "--list", "--format=%(refname:short)", `cambio/${id}`), "");
      assert.equal((await originalFetch(`${second.url}/api/change/${other}/reject`, { method: "POST" })).status, 200);
    } finally {
      second.child.kill("SIGTERM");
      await second.exited;
    }
    return id;
  };
  await killedAfterMerge("Piloto");
  const cut = await killedAfterMerge("Hosting", "true");
  assert.equal(JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"))[cut].publish.notified, true, "sale el aviso de publicación interrumpida");
  console.log("✓ Al arrancar, lo que ya está en main queda aprobado (con aviso y en el historial); lo demás sigue pendiente.");

  console.log("\n--- SIGTERM a mitad de la publicación ---");
  const childPreview = path.join(tempRoot, "previews-hijo");
  const { spawn } = require("node:child_process");
  // El servidor imprime AGENT_PORT tal cual: se le da un puerto libre de verdad.
  const free = require("node:net").createServer();
  await new Promise(resolve => free.listen(0, "127.0.0.1", resolve));
  const port = free.address().port;
  await new Promise(resolve => free.close(resolve));
  const child = spawn(process.execPath, [path.join(__dirname, "../agente/server.js")], {
    env: { ...process.env, AGENT_PREVIEW_DIR: childPreview, AGENT_PORT: String(port), AGENT_PUBLISH_CMD: "sleep 30" },
    stdio: ["ignore", "pipe", "inherit"]
  });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", chunk => { if (String(chunk).includes("activo en")) resolve(); });
    child.on("exit", () => reject(new Error("el servidor hijo terminó antes de escuchar")));
  });
  originalFetch(`http://127.0.0.1:${port}/api/publish`, { method: "POST", headers: auth }).catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 500));
  const exited = new Promise(resolve => child.on("exit", resolve));
  child.kill("SIGTERM");
  await exited;
  const lines = fs.readFileSync(path.join(childPreview, "historial.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(lines.at(-1).status, "publish_interrupted");
  console.log("✓ Al cerrar con una publicación en curso queda publish_interrupted en el historial.");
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
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
