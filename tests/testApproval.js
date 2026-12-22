// Aprobación con git: imágenes que el .gitignore del sitio ignora, cambios pendientes independientes
// (se rebasan y vuelven a revisión), cambios en el mismo archivo (409), errores reales de git (500 con el mensaje)
// y estado que no se pudo guardar (la rama sobrevive).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "approval-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");

const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
const commit = message => git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", message);
const html = (heading, logo = "img/logo.png") => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title><link rel="stylesheet" href="css/styles.css"></head>
<body><main><h1>${heading}</h1><img src="${logo}" alt="Logo"></main></body>
</html>`;
const css = color => `h1 { color: ${color}; }`;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });
fs.mkdirSync(path.join(siteDir, "img"));
fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
fs.writeFileSync(path.join(siteDir, "css/styles.css"), css("navy"));
fs.writeFileSync(path.join(siteDir, "img/logo.png"), png);
// Sitio que ignora las subidas y los PNG (un .gitignore típico de plantilla).
fs.writeFileSync(path.join(siteDir, ".gitignore"), "assets/uploads/\n*.png\n!img/logo.png\n");
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
commit("base");

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

// Qué archivo cambia el modelo simulado: "titulo:X" → h1 de index.html; "color:X" → css/styles.css.
let next = {};
const sentImages = [];
const originalFetch = global.fetch;
const reply = data => ({ ok: true, status: 200, json: async () => ({ message: { content: JSON.stringify(data) } }), text: async () => "" });

global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const [{ content: prompt }, { content: user, images }] = JSON.parse(options.body).messages;
  sentImages.push([prompt.slice(0, 40), images, user]);
  if (next.noVision && images) return { ok: false, status: 500, text: async () => "this model is missing data required for image input" };
  const upload = /assets\/uploads\/[a-f0-9]+\.png/.exec(user)?.[0];
  const changes = next.color
    ? [{ file: "css/styles.css", content: css(next.color) }]
    : [{ file: "index.html", content: html(next.title, upload) }];
  if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
    return reply({ explanation: "Cambio de prueba.", changes, completedTasks: [], limitations: [] });
  }
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) return reply({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const server = require("../agente/server");
const { waitChange } = require("./changeResult");
const { postChange } = require("./changeResult");
let base;

async function request(what, extra = {}) {
  next = what;
  const response = await originalFetch(`${base}/api/change`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ instruction: what.title ? `Cambia el título a ${what.title}` : `Cambia el color a ${what.color}`, ...extra })
  });
  const started = await response.json();
  assert.equal(response.status, 202, JSON.stringify(started));
  const result = await waitChange(base, started.id);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return started.id;
}
async function decide(id, action = "approve") {
  const response = await originalFetch(`${base}/api/change/${id}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  return { status: response.status, json: await response.json() };
}
const mainFile = file => fs.readFileSync(path.join(siteDir, file), "utf8");
const branches = () => git("branch", "--list", "--format=%(refname:short)", "cambio/*");

async function main() {
  await new Promise(resolve => server.server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.server.address().port}`;

  console.log("\n--- Imagen subida que el .gitignore del sitio ignora ---");
  const withImage = await request({ title: "Con imagen" }, { images: [{ name: "logo.png", base64: png.toString("base64") }] });
  // B4: el plan lleva la imagen (base64 sin data:) para que el modelo vea qué muestra; revisión y verificación no.
  const planCall = sentImages.find(([prompt]) => prompt.includes("agente de mantenimiento web"));
  assert.deepEqual(planCall[1], [png.toString("base64")], "el plan envía la imagen al modelo");
  assert.match(planCall[2], /\("logo\.png"\) \(es la imagen adjunta número 1[^)]*\).*: assets\/uploads\/[a-f0-9]+\.png/, "nombre, número y ruta de la imagen");
  assert.ok(sentImages.filter(([prompt]) => !/agente de mantenimiento|Corrige una propuesta/.test(prompt)).every(([, images]) => images === undefined));
  let decision = await decide(withImage);
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  const uploaded = /assets\/uploads\/[a-f0-9]+\.png/.exec(mainFile("index.html"))?.[0];
  assert.ok(uploaded, "el HTML publicado usa la imagen subida");
  assert.equal(git("ls-files", "--", uploaded), uploaded, "la imagen debe estar en el commit aprobado");
  assert.ok(Buffer.from(execFileSync("git", ["-C", siteDir, "show", `HEAD:${uploaded}`])).equals(png));
  assert.equal(git("ls-files", "--", ".gitignore"), ".gitignore");
  assert.equal(git("ls-files", "--others", "--ignored", "--exclude-standard"), "", "no se fuerza nada más que la imagen");
  console.log("✓ La imagen ignorada por .gitignore entra al commit aprobado (y solo ella).");

  console.log("\n--- Dos cambios pendientes en archivos distintos ---");
  const title = await request({ title: "Título nuevo" });
  const color = await request({ color: "green" });
  assert.equal((await decide(title)).status, 200);
  // El primer intento solo rebasa la vista previa: la combinación no se publica sin que el cliente la vea.
  decision = await decide(color);
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.match(decision.json.error, /revísala/);
  assert.notEqual(mainFile("css/styles.css"), css("green"));
  assert.equal((await (await originalFetch(`${base}/api/change/${color}`)).json()).status, "pending");
  assert.match(fs.readFileSync(path.join(previewDir, color, "index.html"), "utf8"), /Título nuevo/);
  decision = await decide(color);
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.match(mainFile("index.html"), /<h1>Título nuevo<\/h1>/);
  assert.equal(mainFile("css/styles.css"), css("green"));
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(branches(), "");
  assert.match(git("log", "--format=%s", "-3"), /Cambio .*color[\s\S]*Cambio .*título/i, "historial lineal: el segundo encima del primero");
  console.log("✓ El segundo se rebasa, vuelve a revisión (409) y se publica al aprobarlo otra vez.");

  console.log("\n--- Dos cambios pendientes en el mismo archivo ---");
  const one = await request({ title: "Uno" });
  const two = await request({ title: "Dos" });
  assert.equal((await decide(one)).status, 200);
  const before = git("rev-parse", "HEAD");
  decision = await decide(two);
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.match(decision.json.error, /El sitio cambió/);
  assert.match(mainFile("index.html"), /<h1>Uno<\/h1>/);
  assert.equal(git("rev-parse", "HEAD"), before, "main no se toca");
  assert.equal(git("-C", path.join(previewDir, two), "status", "--porcelain"), "", "sin rebase a medias en el worktree");
  assert.equal((await decide(two, "reject")).status, 200);
  console.log("✓ El segundo da 'el sitio cambió' y main queda con el primero.");

  // main cambió otra parte del mismo archivo (el rebase saldría limpio): igual 409, el cliente no vio esa versión.
  const far = await request({ title: "Lejos" });
  fs.writeFileSync(path.join(siteDir, "index.html"), mainFile("index.html").replace("<title>Prueba</title>", "<title>Otro título</title>"));
  git("add", "-A");
  commit("main cambia el <title>");
  decision = await decide(far);
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.doesNotMatch(mainFile("index.html"), /Lejos/);
  assert.equal((await decide(far, "reject")).status, 200);
  // main renombró el archivo que toca el cambio.
  const renamed = await request({ title: "Renombrado" });
  git("mv", "index.html", "inicio.html");
  commit("main renombra");
  decision = await decide(renamed);
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.equal(fs.existsSync(path.join(siteDir, "index.html")), false);
  assert.equal((await decide(renamed, "reject")).status, 200);
  git("mv", "inicio.html", "index.html");
  commit("main vuelve a index.html");
  console.log("✓ Otra parte del mismo archivo o un renombre en main también dan 409.");

  console.log("\n--- Sitio con HEAD separado ---");
  const detached = await request({ color: "olive" });
  git("checkout", "-q", "--detach");
  decision = await decide(detached);
  git("checkout", "-q", "main");
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.equal(decision.json.error, "El sitio no está en una rama (HEAD separado). Vuelve a main antes de continuar.");
  assert.equal((await decide(detached, "reject")).status, 200);
  console.log("✓ Con HEAD separado aprobar da 409 y no mueve nada.");

  console.log("\n--- Error de git que no es 'el sitio cambió' ---");
  const locked = await request({ color: "red" });
  const lock = path.join(siteDir, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  decision = await decide(locked);
  fs.unlinkSync(lock);
  assert.equal(decision.status, 500, JSON.stringify(decision.json));
  assert.match(decision.json.error, /index\.lock/, "el mensaje real de git llega al cliente");
  assert.equal(mainFile("css/styles.css"), css("green"));
  assert.equal((await decide(locked)).status, 200, "sigue pendiente y se puede aprobar después");
  assert.equal(mainFile("css/styles.css"), css("red"));
  console.log("✓ Un error de git distinto da 500 con su mensaje y el cambio sigue pendiente.");

  console.log("\n--- Rebase que falla sin conflicto ---");
  const first = await request({ title: "Antes del hook" });
  const second = await request({ color: "purple" });
  assert.equal((await decide(first)).status, 200);
  const hook = path.join(siteDir, ".git", "hooks", "pre-rebase");
  fs.writeFileSync(hook, "#!/bin/sh\necho hook dice no >&2\nexit 1\n", { mode: 0o755 });
  decision = await decide(second);
  fs.unlinkSync(hook);
  assert.equal(decision.status, 500, JSON.stringify(decision.json));
  assert.match(decision.json.error, /hook dice no/);
  assert.equal(git("-C", path.join(previewDir, second), "status", "--porcelain"), "");
  assert.equal((await decide(second)).status, 409, "rebase limpio: vuelve a revisión");
  assert.equal((await decide(second)).status, 200);
  assert.equal(mainFile("css/styles.css"), css("purple"));
  console.log("✓ Un rebase que falla por un hook da 500 con su mensaje, no 'el sitio cambió'.");

  console.log("\n--- Falla al guardar el estado tras publicar ---");
  const unsaved = await request({ color: "teal" });
  const tmp = path.join(previewDir, "estado.json.tmp");
  fs.mkdirSync(tmp);
  decision = await decide(unsaved);
  assert.equal(decision.status, 500, JSON.stringify(decision.json));
  assert.equal(branches(), `cambio/${unsaved}`, "la rama sobrevive si no se pudo guardar el estado");
  assert.equal(mainFile("css/styles.css"), css("purple"), "main vuelve atrás: el cambio sigue pendiente");
  fs.rmSync(tmp, { recursive: true });
  decision = await decide(unsaved);
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.equal((await (await originalFetch(`${base}/api/change/${unsaved}`)).json()).status, "approved");
  assert.equal(branches(), "");
  assert.equal(mainFile("css/styles.css"), css("teal"));
  console.log("✓ Si no se puede guardar el estado, la rama sigue y reaprobar termina bien.");

  const regretted = await request({ color: "black" });
  const beforeRegret = git("rev-parse", "HEAD");
  fs.mkdirSync(tmp);
  assert.equal((await decide(regretted)).status, 500);
  fs.rmSync(tmp, { recursive: true });
  assert.equal((await decide(regretted, "reject")).status, 200);
  assert.equal(git("rev-parse", "HEAD"), beforeRegret);
  assert.equal(mainFile("css/styles.css"), css("teal"), "lo rechazado no queda en el sitio");
  assert.equal(git("status", "--porcelain"), "");
  console.log("✓ Si aprobar no se pudo guardar y luego se rechaza, el cambio no queda en main.");

  console.log("\n--- Adjuntos que no son imagen e imágenes sin usar ---");
  const pdf = { name: "factura.pdf", base64: Buffer.from("%PDF-1.4\n%falso\n").toString("base64") };
  const withPdf = await request({ title: "Con PDF" }, { images: [pdf, { name: "logo.png", base64: png.toString("base64") }] });
  const pdfEntry = (await waitChange(base, withPdf)).entry;
  assert.equal(pdfEntry.status, "pending");
  assert.equal(pdfEntry.result.limitations[0], "El adjunto factura.pdf no se usó: solo se aceptan imágenes (PNG, JPG, GIF, WebP, AVIF, ICO o SVG) de hasta 2 MB.");
  const usedUpload = /assets\/uploads\/[a-f0-9]+\.png/.exec(fs.readFileSync(path.join(previewDir, withPdf, "index.html"), "utf8"))?.[0];
  assert.ok(usedUpload && fs.existsSync(path.join(previewDir, withPdf, usedUpload)), "la imagen válida se usa y se queda");
  assert.equal((await decide(withPdf, "reject")).status, 200);
  next = { title: "Teléfono" };
  const phone = await postChange(base, { instruction: "cambia el teléfono a 555-1234", images: [pdf] });
  assert.equal(phone.status, 200, JSON.stringify(phone.body));
  assert.match(phone.body.limitations[0], /^El adjunto factura\.pdf no se usó/);
  assert.equal((await decide(phone.entry.id, "reject")).status, 200);
  const logoOnlyPdf = await postChange(base, { instruction: "cambia el logo por esta imagen", images: [pdf] });
  assert.equal(logoOnlyPdf.status, 400);
  assert.equal(logoOnlyPdf.body.error, "Solo se aceptan imágenes PNG, JPG, GIF, WEBP, AVIF, ICO o SVG.");
  console.log("✓ Un PDF se salta con una nota en limitations; si era la única imagen de un pedido de imagen, el 400 de siempre.");

  const unusedImage = await request({ color: "orange" }, { images: [{ name: "foto.png", base64: png.toString("base64") }] });
  // main ya trae la imagen aprobada en la primera prueba: la rama no debe sumar ninguna.
  assert.equal(git("ls-tree", "-r", "--name-only", `cambio/${unusedImage}`, "--", "assets/uploads"), git("ls-tree", "-r", "--name-only", "main", "--", "assets/uploads"), "la imagen sin usar no entra a la rama");
  assert.deepEqual(fs.readdirSync(path.join(previewDir, unusedImage, "assets", "uploads")), [path.basename(uploaded)]);
  assert.equal((await decide(unusedImage, "reject")).status, 200);
  console.log("✓ Una imagen subida que el plan no usa no queda en la rama de la vista previa.");

  console.log("\n--- Modelo sin visión ---");
  sentImages.length = 0;
  const textOnly = await request({ title: "Sin vision", noVision: true }, { images: [{ name: "logo.png", base64: png.toString("base64") }] });
  assert.ok(sentImages.some(([prompt, images]) => prompt.includes("agente de mantenimiento web") && images === undefined), "repite el plan sin imágenes");
  assert.equal((await decide(textOnly)).status, 200, "el cambio queda pendiente y se aprueba");
  console.log("✓ Si Ollama rechaza las imágenes, el plan se repite solo con texto.");

  console.log("\n--- git merge que falla a la mitad (disco lleno) ---");
  // Un git envuelto que, solo en el merge, no puede escribir archivos de más de 100 KB.
  const bin = path.join(tempRoot, "bin");
  fs.mkdirSync(bin);
  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" merge --ff-only "*) trap '' XFSZ; ulimit -f 200;; esac\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const originalPath = process.env.PATH;
  const headBefore = git("rev-parse", "HEAD");
  const bigPng = Buffer.concat([png, require("node:crypto").randomBytes(1024 * 1024)]);
  const half = await request({ title: "Foto grande" }, { images: [{ name: "logo.png", base64: bigPng.toString("base64") }] });
  fs.mkdirSync(path.join(siteDir, "cache", "tmp"), { recursive: true }); // git status no muestra carpetas vacías
  process.env.PATH = `${bin}:${originalPath}`;
  try { decision = await decide(half); } finally { process.env.PATH = originalPath; }
  assert.equal(decision.status, 500, JSON.stringify(decision.json));
  assert.match(decision.json.error, /unable to write file/, "llega el error original de git");
  assert.equal(git("status", "--porcelain"), "", "el sitio queda limpio");
  assert.equal(git("rev-parse", "HEAD"), headBefore);
  assert.ok(fs.existsSync(path.join(siteDir, "cache", "tmp")), "lo que no es del cambio no se borra");
  decision = await decide(half);
  assert.equal(decision.status, 200, JSON.stringify(decision.json));
  assert.match(mainFile("index.html"), /<h1>Foto grande<\/h1>/);
  assert.equal(git("status", "--porcelain"), "");
  console.log("✓ Un merge a medias da 500, el sitio vuelve a como estaba y la segunda aprobación entra.");

  const rebased = await request({ color: "orange" });
  assert.equal((await decide(await request({ title: "Antes" }))).status, 200);
  const devFile = path.join(siteDir, "dev.txt");
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" rebase "*) echo dev > "${devFile}";; esac\nexec "${realGit}" "$@"\n`);
  process.env.PATH = `${bin}:${originalPath}`;
  try { decision = await decide(rebased); } finally { process.env.PATH = originalPath; }
  assert.equal(decision.status, 409, JSON.stringify(decision.json));
  assert.equal(fs.readFileSync(devFile, "utf8"), "dev\n", "un 409 no borra lo que otra persona guardó mientras tanto");
  console.log("✓ Un 409 por rebase no toca el trabajo ajeno en el sitio.");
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
