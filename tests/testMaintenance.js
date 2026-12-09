// Limpieza de respaldos y candado entre procesos (agente.pid).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-test-"));
const backupDir = path.join(tempRoot, "backups");
const previewDir = path.join(tempRoot, "previews");
process.env.AGENT_SITE_DIR = tempRoot;
process.env.AGENT_BACKUP_DIR = backupDir;
process.env.AGENT_PREVIEW_DIR = previewDir;

const { pruneBackups, claimPidFile } = require("../agente/server");

try {
  // 25 respaldos automáticos + 1 manual: quedan los 20 más nuevos y el manual.
  const stamps = Array.from({ length: 25 }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1 + i)).toISOString().replace(/[:.]/g, "-"));
  for (const name of [...stamps, "site-legacy-bak"]) {
    fs.mkdirSync(path.join(backupDir, name), { recursive: true });
  }
  fs.mkdirSync(path.join(backupDir, stamps[0], ".retirados"));
  pruneBackups();
  assert.deepEqual(fs.readdirSync(backupDir).sort(), [stamps[0], ...stamps.slice(5), "site-legacy-bak"].sort());
  console.log("✓ Se conservan los 20 respaldos más nuevos, las copias manuales y los que guardan páginas apartadas.");

  const pidFile = path.join(previewDir, "agente.pid");
  fs.mkdirSync(previewDir, { recursive: true });
  const hasProc = fs.existsSync("/proc/self/cmdline");

  if (hasProc) {
    // Otro agente vivo (un hijo cuyo cmdline es "node ... agente/server.js") sobre el mismo sitio: no se arranca.
    const fakeAgent = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "agente/server.js"],
      { cwd: path.join(__dirname, ".."), stdio: "ignore" });
    try {
      fs.writeFileSync(pidFile, String(fakeAgent.pid));
      assert.throws(() => claimPidFile(), /Ya hay otro agente/);
    } finally {
      fakeAgent.kill("SIGKILL");
    }

    // pid reutilizado por el agente de otro cliente (mismo código, otro AGENT_PREVIEW_DIR): se reclama.
    const otherClient = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "agente/server.js"],
      { cwd: path.join(__dirname, ".."), stdio: "ignore", env: { ...process.env, AGENT_PREVIEW_DIR: path.join(tempRoot, "otro") } });
    try {
      fs.writeFileSync(pidFile, String(otherClient.pid));
      claimPidFile();
      assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));
    } finally {
      otherClient.kill("SIGKILL");
    }

    // Agente lanzado desde otra copia del código pero con nuestro AGENT_PREVIEW_DIR: no se arranca.
    const otherCheckout = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "otra-copia/agente/server.js"],
      { cwd: tempRoot, stdio: "ignore" });
    try {
      fs.writeFileSync(pidFile, String(otherCheckout.pid));
      assert.throws(() => claimPidFile(), /Ya hay otro agente/);
    } finally {
      otherCheckout.kill("SIGKILL");
    }

    // pid reutilizado por un proceso vivo que no es agente (node tests/runAll.js): se reclama.
    fs.writeFileSync(pidFile, String(process.ppid));
    claimPidFile();
    assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));

    // pid 1 (de root): EPERM como usuario normal o cmdline ajeno como root; se reclama.
    fs.writeFileSync(pidFile, "1");
    claimPidFile();
    assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));
  }

  // pid de un proceso que ya terminó: se reclama.
  const deadPid = spawnSync(process.execPath, ["-e", "0"]).pid;
  fs.writeFileSync(pidFile, String(deadPid));
  claimPidFile();
  assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));
  console.log("✓ agente.pid impide dos agentes sobre el mismo sitio y se recupera si el anterior murió o su pid se reutilizó.");

  // chmod que falla (disco sin permisos POSIX o carpeta ajena): avisa con la carpeta y el motivo, y arranca igual.
  const chmod = fs.chmodSync;
  const warnings = [];
  const warn = console.warn;
  fs.chmodSync = () => { const error = new Error("operación no permitida"); error.code = "EPERM"; throw error; };
  console.warn = message => warnings.push(message);
  try {
    claimPidFile();
  } finally {
    fs.chmodSync = chmod;
    console.warn = warn;
  }
  assert.equal(warnings.length, 2, JSON.stringify(warnings));
  assert.ok(warnings.every(message => message.includes("EPERM")) && warnings.some(message => message.includes(process.env.AGENT_BACKUP_DIR)), JSON.stringify(warnings));
  console.log("✓ Un chmod que falla en claimPidFile solo avisa (carpeta y motivo).");

  console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
} catch (error) {
  console.error("PRUEBA FALLIDA:", error);
  process.exitCode = 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
