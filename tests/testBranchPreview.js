// Tareas 2–4: cambio en rama git, vista previa y aprobación/rechazo.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "branch-preview-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");

const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
const html = heading => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title><link rel="stylesheet" href="css/styles.css"></head>
<body><main><h1>${heading}</h1></main></body>
</html>`;

fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });
fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
fs.writeFileSync(path.join(siteDir, "css/styles.css"), "h1 { color: navy; }");
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

let nextHeading = "";
let verifierApproves = true;
const originalFetch = global.fetch;

const reply = data => ({
  ok: true,
  status: 200,
  json: async () => ({ message: { content: JSON.stringify(data) } }),
  text: async () => ""
});

global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);

  const prompt = JSON.parse(options.body).messages[0].content;
  const plan = {
    explanation: "Cambio de prueba.",
    changes: [{ file: "index.html", content: html(nextHeading) }],
    completedTasks: ["Cambiar encabezado"],
    limitations: []
  };

  if (prompt.includes("agente de mantenimiento web")) return reply(plan);
  if (prompt.includes("Corrige una propuesta")) return reply(plan);
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) {
    return reply({
      approved: verifierApproves,
      issues: verifierApproves ? [] : ["No se ve el cambio."],
      review: "prueba",
      verifiedTasks: [],
      unverifiedTasks: []
    });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const { server } = require("../agente/server");
let base;

async function call(method, urlPath, body, headers = {}) {
  const response = await originalFetch(base + urlPath, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
    redirect: "manual"
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    csp: response.headers.get("content-security-policy"),
    text,
    json
  };
}

const mainHTML = () => fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
const branches = () => git("branch", "--list", "--format=%(refname:short)", "cambio/*");

async function requestChange(heading) {
  nextHeading = heading;
  return call("POST", "/api/change", { instruction: `Cambia el h1 a ${heading}` });
}

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  console.log("\n--- TAREA 2: cambio en rama ---");
  const first = await requestChange("Primero");
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.status, "pending_approval");
  const id = first.json.id;
  assert.equal(first.json.branch, `cambio/${id}`);
  assert.equal(first.json.previewUrl, `${base}/preview/${id}/`);
  assert.equal(mainHTML(), html("Original"), "main no debe cambiar sin aprobación");
  assert.match(git("log", "-1", "--format=%s", `cambio/${id}`), /^Cambio /);
  console.log("✓ El cambio quedó en su rama con commit y main sigue intacto.");

  verifierApproves = false;
  const failed = await requestChange("Fallido");
  verifierApproves = true;
  assert.equal(failed.status, 422, failed.text);
  assert.equal(branches(), `cambio/${id}`, "la rama fallida debe borrarse");
  assert.deepEqual(fs.readdirSync(previewDir).sort(), [id, "estado.json"].sort());
  console.log("✓ Si la verificación falla se borran worktree y rama.");

  console.log("\n--- TAREA 3: vista previa ---");
  const page = await call("GET", `/preview/${id}/`);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.match(page.text, /Primero/);
  const css = await call("GET", `/preview/${id}/css/styles.css?v=1`);
  assert.equal(css.status, 200);
  assert.match(css.type, /text\/css/);
  assert.equal((await call("GET", `/preview/${id}`)).status, 301);

  assert.match(page.csp, /^sandbox /, "la vista previa debe ir en sandbox");
  for (const origin of ["null", "http://evil.example"]) {
    const forged = await call("POST", `/api/change/${id}/approve`, null, { Origin: origin });
    assert.equal(forged.status, 403, `Origin ${origin}`);
  }
  assert.equal(mainHTML(), html("Original"), "un origen ajeno no puede aprobar");

  fs.symlinkSync("/etc/hostname", path.join(previewDir, id, "fuga.html"));
  for (const bad of [
    `/preview/${id}/%2e%2e/%2e%2e/etc/passwd`,
    `/preview/${id}/..%2f..%2fetc%2fpasswd`,
    `/preview/${id}/.git`,
    `/preview/${id}/fuga.html`,
    `/preview/${id}/no-existe.html`,
    "/preview/no-existe/",
    "/preview/../estado.json"
  ]) {
    assert.equal((await call("GET", bad)).status, 404, bad);
  }
  fs.unlinkSync(path.join(previewDir, id, "fuga.html"));
  console.log("✓ La vista previa sirve el sitio y bloquea rutas fuera del worktree.");

  console.log("\n--- TAREA 4: aprobación ---");
  const approved = await call("POST", `/api/change/${id}/approve`);
  assert.equal(approved.status, 200, approved.text);
  assert.equal(mainHTML(), html("Primero"), "main debe recibir el cambio aprobado");
  assert.equal(branches(), "");
  assert.equal(fs.existsSync(path.join(previewDir, id)), false);
  assert.equal((await call("GET", `/preview/${id}/`)).status, 404);
  assert.equal((await call("POST", `/api/change/${id}/approve`)).status, 409);
  console.log("✓ Aprobar fusiona en main y limpia la rama.");

  const second = await requestChange("Segundo");
  assert.equal(second.status, 200, second.text);
  const rejected = await call("POST", `/api/change/${second.json.id}/reject`);
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(mainHTML(), html("Primero"), "rechazar no toca main");
  assert.equal(branches(), "");
  console.log("✓ Rechazar borra la rama sin tocar main.");

  const third = await requestChange("Tercero");
  fs.writeFileSync(path.join(siteDir, "css/styles.css"), "h1 { color: red; }");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "main avanzó");
  const stale = await call("POST", `/api/change/${third.json.id}/approve`);
  assert.equal(stale.status, 409, stale.text);
  assert.equal(mainHTML(), html("Primero"));
  assert.equal((await call("POST", `/api/change/${third.json.id}/reject`)).status, 200);
  console.log("✓ Una rama desactualizada no se fusiona.");

  assert.equal((await call("POST", "/api/change/no-existe/approve")).status, 404);
  assert.equal(JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"))[id].status, "approved");
  console.log("✓ Estado guardado en estado.json.");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = originalFetch;
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
