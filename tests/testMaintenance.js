// Limpieza de respaldos y candado entre procesos (agente.pid).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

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
  pruneBackups();
  assert.deepEqual(fs.readdirSync(backupDir).sort(), [...stamps.slice(5), "site-legacy-bak"].sort());
  console.log("✓ Se conservan los 20 respaldos más nuevos y las copias manuales.");

  // Otro agente vivo (el proceso padre) usando el mismo sitio: no se arranca.
  const pidFile = path.join(previewDir, "agente.pid");
  fs.mkdirSync(previewDir, { recursive: true });
  fs.writeFileSync(pidFile, String(process.ppid));
  assert.throws(() => claimPidFile(), /Ya hay otro agente/);

  // pid de un proceso que ya terminó: se reclama.
  const deadPid = spawnSync(process.execPath, ["-e", "0"]).pid;
  fs.writeFileSync(pidFile, String(deadPid));
  claimPidFile();
  assert.equal(fs.readFileSync(pidFile, "utf8"), String(process.pid));
  console.log("✓ agente.pid impide dos agentes sobre el mismo sitio y se recupera si el anterior murió.");

  console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
} catch (error) {
  console.error("PRUEBA FALLIDA:", error);
  process.exitCode = 1;
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
