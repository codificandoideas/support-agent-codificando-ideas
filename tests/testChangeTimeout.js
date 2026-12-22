// AGENT_CHANGE_TIMEOUT_MS: al vencer se cancela el trabajo (también la llamada en curso a Ollama), el sitio queda como
// estaba, no quedan ramas ni vistas previas y el candado se suelta. Ollama falso por http que deja colgada una llamada.
// Con el argumento "directo" corre solo el modo directo (sin git), que necesita su propia configuración al cargar.
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFile, execFileSync, spawnSync } = require("node:child_process");
const { MARKERS } = require("./fakeOllama");

const DIRECT = process.argv[2] === "directo";
// Holgado para que las inspecciones de Playwright quepan antes de la llamada que se cuelga.
const LIMIT = 8000;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "change-timeout-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
const indexFile = path.join(siteDir, "index.html");
const html = '<!DOCTYPE html>\n<html lang="es">\n<head><meta charset="UTF-8"><title>Prueba</title></head>\n<body><main><h1>Original</h1></main></body>\n</html>\n';
const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(indexFile, html);
if (!DIRECT) {
  execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
}

const edit = replace => ({ explanation: "Cambio de prueba.", changes: [{ file: "index.html", edits: [{ find: "<h1>Original</h1>", replace }] }], completedTasks: [], limitations: [] });
const GOOD = edit("<h1>Nuevo</h1>");
const verdict = approved => ({ approved, issues: approved ? [] : ["Simulado: no cumple."], review: "Simulado.", verifiedTasks: [], unverifiedTasks: [] });
// Cuelga la llamada: nunca responde; solo termina si el agente corta la conexión.
const HANG = Symbol("colgada");

// answer(kind, n): respuesta de la llamada número n de ese tipo (plan, repair, review, verify).
let answer;
let calls = [];
let cutConnections = 0;
let onHang = () => {};
const ollama = http.createServer((req, res) => {
  let raw = "";
  req.on("data", chunk => raw += chunk);
  req.on("end", () => {
    const system = JSON.parse(raw).messages[0].content;
    const kind = Object.keys(MARKERS).find(key => system.startsWith(MARKERS[key]));
    calls.push(kind);
    const data = answer(kind, calls.filter(call => call === kind).length);
    if (data === HANG) {
      onHang();
      res.on("close", () => cutConnections++);
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { role: "assistant", content: JSON.stringify(data) }, done: true, done_reason: "stop" }));
  });
});
const received = [];
const receiver = http.createServer((req, res) => {
  let raw = "";
  req.on("data", chunk => raw += chunk);
  req.on("end", () => { received.push(JSON.parse(raw)); res.end("ok"); });
});
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function scenario(next) {
  answer = next;
  calls = [];
  cutConnections = 0;
}

// Tras el corte: conexión cerrada, ninguna llamada más, sin rama ni vista previa y el sitio intacto.
async function assertClean(last, name) {
  const count = calls.length;
  await wait(500);
  assert.equal(calls.length, count, `${name}: no llegan más llamadas`);
  assert.equal(calls.at(-1), last, `${name}: venció durante ${last} (${calls})`);
  assert.equal(cutConnections, 1, `${name}: la llamada en curso se cortó`);
  assert.equal(fs.readFileSync(indexFile, "utf8"), html, `${name}: el sitio queda igual`);
  if (DIRECT) return;
  assert.equal(git("branch", "--list", "cambio/*"), "", `${name}: sin rama`);
  assert.equal(git("status", "--porcelain"), "", `${name}: sin restos en el sitio`);
  assert.deepEqual(fs.readdirSync(previewDir, { withFileTypes: true }).filter(entry => entry.isDirectory()), [], `${name}: sin vista previa`);
}
const timedOut = error => {
  assert.equal(error.code, "CHANGE_TIMEOUT", error.stack);
  assert.match(error.message, /^El cambio tardó más de .* minutos y se canceló/);
  return true;
};

async function direct(handleChange) {
  let applied;
  onHang = () => { applied = fs.readFileSync(indexFile, "utf8"); };
  scenario(kind => kind === "plan" ? GOOD : kind === "review" ? verdict(true) : HANG);
  await assert.rejects(handleChange("Cambia el título a Nuevo"), timedOut);
  assert.match(applied, /<h1>Nuevo<\/h1>/, "venció con el cambio ya aplicado en el sitio");
  await assertClean("verify", "modo directo");
  console.log("✓ Modo directo: vence después de aplicar y index.html vuelve al original byte a byte.");
}

async function preview({ handleChange, server }, change) {
  for (const [value, ignored] of [["-1", true], ["Infinity", true], ["2592000000", true], ["2147483647", false], ["", false]]) {
    const { status, stderr } = spawnSync(process.execPath, ["-e", 'require("./agente/server")'],
      { cwd: path.join(__dirname, ".."), encoding: "utf8", env: { ...process.env, AGENT_CHANGE_TIMEOUT_MS: value } });
    assert.equal(status, 0, stderr);
    assert.equal(/AGENT_CHANGE_TIMEOUT_MS=.*se usan 20 min/.test(stderr), ignored, `tope "${value}": ${stderr}`);
  }
  console.log("✓ Un tope negativo, infinito o de más de 24,8 días se ignora con aviso.");

  const { inspectSite } = require("../agente/browser");
  const cut = Object.assign(new Error("corte"), { code: "CHANGE_TIMEOUT" });
  await assert.rejects(inspectSite("before", { siteDir, signal: AbortSignal.abort(cut) }), error => error === cut);
  console.log("✓ inspectSite se corta con la señal.");

  scenario(() => HANG);
  await assert.rejects(handleChange("Cambia el título a Nuevo"), timedOut);
  await assertClean("plan", "plan");
  assert.equal(calls.length, 1);
  assert.ok(!fs.existsSync(path.join(tempRoot, "backups")), "venció antes del respaldo");
  console.log("✓ Vence durante el plan: CHANGE_TIMEOUT, sin rama, sin vista previa y el sitio igual.");

  // El candado quedó libre y un cambio que termina antes del tope no se ve afectado.
  scenario(kind => kind === "plan" ? GOOD : verdict(true));
  const ok = await handleChange("Cambia el título a Nuevo");
  assert.equal(ok.status, "pending_approval");
  assert.equal(change.signal, undefined, "la señal no queda puesta");
  assert.match(fs.readFileSync(path.join(previewDir, ok.id, "index.html"), "utf8"), /<h1>Nuevo<\/h1>/);
  git("worktree", "remove", "--force", path.join(previewDir, ok.id));
  git("branch", "-D", ok.branch);
  console.log("✓ Tras el corte, un cambio nuevo arranca y termina normal antes del tope.");

  scenario(kind => kind === "plan" ? GOOD : kind === "review" ? verdict(false) : HANG);
  await assert.rejects(handleChange("Cambia el título a Nuevo"), timedOut);
  await assertClean("repair", "primera corrección");
  console.log("✓ Vence durante la primera corrección: CHANGE_TIMEOUT, no \"plan inválido\".");

  // Dos planes que rompen "solo editar" con problemas distintos: la segunda reparación es la extra.
  scenario((kind, n) => kind === "plan" ? edit("<h2>Nuevo</h2>") : kind === "repair" && n === 1 ? edit('<h1 onclick="x()">Nuevo</h1>') : HANG);
  await assert.rejects(handleChange("Cambia el título a Nuevo"), timedOut);
  await assertClean("repair", "reparación extra");
  assert.deepEqual(calls, ["plan", "repair", "repair"]);
  console.log("✓ Vence durante la reparación extra de solo editar: CHANGE_TIMEOUT.");

  // Por HTTP, tras aplicar y verificar: la reparación del bucle principal.
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  scenario(kind => kind === "plan" ? GOOD : kind === "review" ? verdict(true) : kind === "verify" ? verdict(false) : HANG);
  const posted = await (await fetch(`${base}/api/change`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction: "Cambia el título a Nuevo", ref: "T-1" })
  })).json();
  let entry;
  for (const end = Date.now() + LIMIT + 10000; Date.now() < end; await wait(100)) {
    entry = await (await fetch(`${base}/api/change/${posted.id}`)).json();
    if (entry.status !== "running" && received.length) break;
  }
  assert.equal(entry.status, "failed", JSON.stringify(entry));
  assert.match(entry.result.error, /se canceló\. Se restauraron los archivos originales\./);
  await assertClean("repair", "reparación por HTTP");
  assert.ok(calls.includes("verify"));
  const failed = received.filter(({ event }) => event === "change.failed");
  assert.equal(failed.length, 1, JSON.stringify(received));
  assert.equal(failed[0].id, posted.id);
  assert.equal(failed[0].code, "CHANGE_TIMEOUT");
  assert.equal(failed[0].ref, "T-1");
  console.log("✓ Por HTTP, durante una reparación: status failed y aviso change.failed con code CHANGE_TIMEOUT.");
}

(async () => {
  Object.assign(process.env, {
    AGENT_SITE_DIR: siteDir,
    AGENT_PREVIEW_DIR: previewDir,
    AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
    AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
    AGENT_CHANGE_TIMEOUT_MS: String(LIMIT),
    AGENT_DIRECT_MODE: DIRECT ? "1" : "",
    AGENT_NOTIFY_URL: DIRECT ? "" : await listen(receiver),
    AGENT_TOKEN: "",
    AGENT_PUBLIC_URL: "",
    AGENT_PUBLISH_CMD: "",
    OLLAMA_URL: `${await listen(ollama)}/api/chat`
  });
  // En paralelo con lo demás: es otro proceso con su propio sitio.
  const child = DIRECT ? null : new Promise((resolve, reject) => execFile(process.execPath, [__filename, "directo"], (error, stdout, stderr) =>
    error ? reject(new Error(`Modo directo: ${stdout}${stderr}`)) : resolve(stdout)));
  child?.catch(() => {});
  const agent = require("../agente/server");
  try {
    if (DIRECT) await direct(agent.handleChange);
    else {
      await preview(agent, require("../agente/changeVerifier").change);
      console.log((await child).match(/^✓.*$/gm).join("\n"));
      console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
    }
  } finally {
    for (const server of [ollama, receiver, agent.server]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})().catch(error => {
  console.error("PRUEBA FALLIDA:", error);
  process.exit(1);
});
