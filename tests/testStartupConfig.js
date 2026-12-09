// Arranque: AGENT_PREVIEW_DIR no puede ser ni contener el sitio, los respaldos o el agente; y AGENT_EDIT_ONLY=0 con
// publicación avisa al arrancar y health lo expone.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync, execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "startup-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(siteDir);
const base = {
  ...process.env,
  AGENT_SITE_DIR: siteDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  AGENT_PORT: "1",
  AGENT_TOKEN: "",
  AGENT_PUBLIC_URL: "",
  AGENT_PUBLISH_CMD: "",
  AGENT_EDIT_ONLY: ""
};
// Solo carga el módulo: los errores de configuración salen al cargarlo, antes de escuchar o limpiar nada.
const load = env => spawnSync(process.execPath, ["-e", "require('./agente/server')"], { cwd: path.join(__dirname, ".."), env: { ...base, ...env }, encoding: "utf8", timeout: 20000 });

try {
  // Un enlace al sitio también es el sitio.
  fs.symlinkSync(siteDir, path.join(tempRoot, "enlace"));
  for (const previewDir of [siteDir, tempRoot, path.join(tempRoot, "backups"), path.join(__dirname, ".."), path.join(tempRoot, "enlace")]) {
    const run = load({ AGENT_PREVIEW_DIR: previewDir });
    assert.notEqual(run.status, 0, previewDir);
    assert.match(run.stderr, /AGENT_PREVIEW_DIR .* no puede ser ni contener/, run.stderr);
  }
  // El arranque real (server.js directo) también se niega antes de limpiar vistas previas.
  // Repo git con una subcarpeta: sin la validación, cleanOrphanPreviews la tomaría por vista previa huérfana y la borraría.
  fs.writeFileSync(path.join(siteDir, "index.html"), "<h1>Hola</h1>");
  fs.mkdirSync(path.join(siteDir, "img"));
  fs.writeFileSync(path.join(siteDir, "img", "logo.png"), "x");
  execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
  execFileSync("git", ["-C", siteDir, "add", "-A"]);
  execFileSync("git", ["-C", siteDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
  const real = spawnSync(process.execPath, ["agente/server.js"], { cwd: path.join(__dirname, ".."), env: { ...base, AGENT_PREVIEW_DIR: siteDir }, encoding: "utf8", timeout: 20000 });
  assert.notEqual(real.status, 0);
  assert.match(real.stderr, /no puede ser ni contener/);
  assert.ok(fs.existsSync(path.join(siteDir, "img", "logo.png")), "el sitio sigue intacto");
  console.log("✓ AGENT_PREVIEW_DIR igual o por encima del sitio, respaldos o agente: no arranca.");

  const ok = load({ AGENT_PREVIEW_DIR: path.join(tempRoot, "previews") });
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stderr, /AVISO/);
  console.log("✓ Una carpeta propia de vistas previas arranca.");

  // Con umask 022 el sitio queda legible, pero vistas previas y respaldos se cierran al usuario del servicio.
  const claimed = spawnSync(process.execPath, ["-e", "process.umask(0o022); require('./agente/server').claimPidFile()"], { cwd: path.join(__dirname, ".."), env: { ...base, AGENT_PREVIEW_DIR: path.join(tempRoot, "previews") }, encoding: "utf8", timeout: 20000 });
  assert.equal(claimed.status, 0, claimed.stderr);
  assert.equal(fs.statSync(path.join(tempRoot, "previews")).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(tempRoot, "backups")).mode & 0o777, 0o700);
  console.log("✓ Al arrancar, vistas previas y respaldos quedan en 0700.");

  const warned = load({ AGENT_PREVIEW_DIR: path.join(tempRoot, "previews"), AGENT_EDIT_ONLY: "0", AGENT_PUBLISH_CMD: "true" });
  assert.equal(warned.status, 0, warned.stderr);
  assert.match(warned.stderr, /AVISO: AGENT_EDIT_ONLY=0/);
  const quiet = load({ AGENT_PREVIEW_DIR: path.join(tempRoot, "previews"), AGENT_EDIT_ONLY: "0" });
  assert.doesNotMatch(quiet.stderr, /AVISO/);
  console.log("✓ AGENT_EDIT_ONLY=0 con publicación avisa al arrancar; sin publicación, no.");

  console.log("\nRESULTADO: PASS");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
