// syncSite: con remote "origin" (repo del cliente) el agente baja lo que subieron los devs solo por fast-forward; si
// divergieron, 409 site_conflict sin tocar origin ni el sitio. Origin caído o sin origin: el cambio se hace igual.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fakeOllama = require("./fakeOllama").server;

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "site-sync-test-"));
const originDir = path.join(tempRoot, "origin.git");
const devDir = path.join(tempRoot, "dev");
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
const run = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
const commit = (dir, message) => run(dir, "-c", "user.name=dev", "-c", "user.email=dev@t", "commit", "-qm", message);

// Origin bare, un dev con su clon y el sitio del agente clonado del mismo origin.
execFileSync("git", ["init", "-q", "--bare", "-b", "main", originDir]);
fs.cpSync(path.join(__dirname, "fixtures/sitio"), devDir, { recursive: true });
execFileSync("git", ["init", "-q", "-b", "main", devDir]);
run(devDir, "add", "-A");
commit(devDir, "base");
run(devDir, "remote", "add", "origin", originDir);
run(devDir, "push", "-q", "origin", "main");
execFileSync("git", ["clone", "-q", originDir, siteDir]);
const devPush = (file, text) => {
  fs.writeFileSync(path.join(devDir, file), text);
  run(devDir, "add", "-A");
  commit(devDir, `dev: ${file}`);
  run(devDir, "push", "-q", "origin", "main");
  return run(devDir, "rev-parse", "HEAD");
};

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_MODEL = "fake";
delete process.env.AGENT_TOKEN;
delete process.env.AGENT_DIRECT_MODE;
delete process.env.AGENT_PUBLISH_CMD;
delete process.env.AGENT_NOTIFY_URL;

(async () => {
  let server;
  try {
    await new Promise(resolve => fakeOllama.listen(0, "127.0.0.1", resolve));
    process.env.OLLAMA_URL = `http://127.0.0.1:${fakeOllama.address().port}/api/chat`;
    ({ server } = require("../agente/server"));
    const { waitChange } = require("./changeResult");
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (url, body = {}) => {
      const response = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: response.status, json: await response.json(), retryAfter: response.headers.get("retry-after") };
    };
    const change = async title => {
      const started = await post("/api/change", { instruction: `Cambia el título a ${title}` });
      assert.equal(started.status, 202, JSON.stringify(started.json));
      const done = await waitChange(base, started.json.id);
      assert.equal(done.entry.status, "pending", JSON.stringify(done.entry));
      return started.json.id;
    };
    const health = async () => (await (await fetch(`${base}/api/health`)).json()).checks.site;
    const conflictLines = () => (fs.existsSync(path.join(previewDir, "historial.jsonl"))
      ? fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").split("\n").filter(line => line.includes("\"site_conflict\"")) : []);

    console.log("\n--- Edición sin commit: sigue siendo site_uncommitted y no se baja nada ---");
    const devHead = devPush("nuevo.html", "<!DOCTYPE html><html lang=\"es\"><head><meta charset=\"UTF-8\"><title>Nuevo</title></head><body><p>Nuevo</p></body></html>\n");
    const before = run(siteDir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(siteDir, "borrador.txt"), "sin commit");
    const dirty = await post("/api/change", { instruction: "Cambia el título a Sucio" });
    assert.equal(dirty.status, 409, JSON.stringify(dirty.json));
    assert.equal(dirty.json.code, "site_uncommitted");
    assert.equal(run(siteDir, "rev-parse", "HEAD"), before, "con el sitio sucio no se mueve main");
    fs.unlinkSync(path.join(siteDir, "borrador.txt"));
    console.log("✓ Sitio sin commit: 409 site_uncommitted y main quieto.");

    console.log("\n--- El merge de origin/main falla a la mitad: el sitio vuelve a como estaba ---");
    const bin = path.join(tempRoot, "bin");
    fs.mkdirSync(bin);
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" merge --ff-only "*) echo parcial | tee "${siteDir}/index.html" > "${siteDir}/nuevo.html"; exit 128;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const originalPath = process.env.PATH;
    process.env.PATH = `${bin}:${originalPath}`;
    let half;
    try { half = await change("A medias"); } finally { process.env.PATH = originalPath; }
    assert.equal(run(siteDir, "status", "--porcelain"), "", "el sitio queda limpio");
    assert.equal(run(siteDir, "rev-parse", "HEAD"), before);
    assert.equal((await post(`/api/change/${half}/reject`)).status, 200);
    console.log("✓ Un merge de origin/main a medias se deshace y el cambio sigue con el sitio local.");

    console.log("\n--- El dev subió un archivo: el siguiente cambio lo ve ---");
    const first = await change("Uno");
    assert.equal(run(siteDir, "rev-parse", "HEAD"), devHead, "main avanzó por fast-forward al commit del dev");
    assert.ok(fs.existsSync(path.join(previewDir, first, "nuevo.html")), "la vista previa sale de main con el archivo del dev");
    assert.deepEqual(await health(), { ok: true, head: devHead, conflicto: false });
    assert.equal((await post(`/api/change/${first}/approve`)).status, 200);
    const agentHead = run(siteDir, "rev-parse", "HEAD");
    console.log("✓ fetch + merge --ff-only antes de crear la rama; health da head y conflicto false.");

    console.log("\n--- Agente adelante de origin: no sube nada ---");
    const second = await change("Dos");
    assert.equal(run(originDir, "rev-parse", "main"), devHead, "el agente no hace push");
    assert.equal(run(siteDir, "rev-parse", "HEAD"), agentHead);
    assert.equal((await post(`/api/change/${second}/reject`)).status, 200);
    console.log("✓ Con origin/main ancestro de HEAD no se toca nada.");

    console.log("\n--- Divergieron: 409 site_conflict, origin y sitio intactos ---");
    const otherDev = devPush("otro.html", "<p>otro</p>\n");
    const siteFiles = () => run(siteDir, "ls-files", "-s") + run(siteDir, "status", "--porcelain");
    const snapshot = siteFiles();
    for (let i = 0; i < 2; i++) {
      const conflict = await post("/api/change", { instruction: "Cambia el título a Tres" });
      assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
      assert.equal(conflict.json.code, "site_conflict");
      assert.equal(conflict.json.applied, false);
      assert.equal(conflict.retryAfter, null, "sin Retry-After: lo resuelve una persona");
    }
    assert.equal(run(originDir, "rev-parse", "main"), otherDev, "origin no cambia");
    assert.equal(run(siteDir, "rev-parse", "HEAD"), agentHead, "el sitio no cambia");
    assert.equal(siteFiles(), snapshot);
    assert.equal(conflictLines().length, 1, "una sola línea en el historial por conflicto");
    assert.deepEqual(JSON.parse(conflictLines()[0]), { ...JSON.parse(conflictLines()[0]), head: agentHead, origin: otherDev });
    assert.equal((await health()).conflicto, true);
    // Lo resuelve una persona uniendo las dos historias; el siguiente pedido ya entra.
    run(siteDir, "-c", "user.name=op", "-c", "user.email=op@t", "merge", "-q", "--no-edit", "origin/main");
    const third = await change("Tres");
    assert.equal((await health()).conflicto, false);
    assert.equal((await post(`/api/change/${third}/reject`)).status, 200);
    console.log("✓ Divergencia: 409 sin Retry-After, una línea en historial.jsonl, nada se toca; al unirlas se destraba.");

    console.log("\n--- Origin inalcanzable: el cambio se hace con el sitio local ---");
    run(siteDir, "remote", "set-url", "origin", path.join(tempRoot, "no-existe.git"));
    const offline = await change("Cuatro");
    assert.equal((await post(`/api/change/${offline}/reject`)).status, 200);
    console.log("✓ fetch falla: se anota en el log y el cambio sigue.");

    console.log("\n--- Sin origin: igual que antes ---");
    run(siteDir, "remote", "remove", "origin");
    const local = await change("Cinco");
    assert.equal((await health()).conflicto, false);
    assert.equal((await post(`/api/change/${local}/approve`)).status, 200);
    assert.match(fs.readFileSync(path.join(siteDir, "index.html"), "utf8"), /<h1>Cinco<\/h1>/);
    console.log("✓ Sin remote origin no se intenta nada.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    server?.close();
    fakeOllama.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
