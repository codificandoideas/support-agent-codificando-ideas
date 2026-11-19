// Página de chat (GET /): envía instrucción + imagen y muestra el enlace de revisión o el error del servidor.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chat-page-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");

const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
const html = (heading, logo = "img/logo.png") => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title><link rel="stylesheet" href="css/styles.css"></head>
<body><main><h1>${heading}</h1><img src="${logo}" alt="Logo"></main></body>
</html>`;

// PNG real de 1x1 (el servidor lee las medidas del IHDR).
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return out;
};
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])),
  chunk("IDAT", zlib.deflateSync(Buffer.from([0, 255, 0, 0]))),
  chunk("IEND", Buffer.alloc(0))
]);

// La preparación del sitio va dentro de main(): si falla, el finally igual borra tempRoot.

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
const reply = data => ({
  ok: true,
  status: 200,
  json: async () => ({ message: { content: JSON.stringify(data) } }),
  text: async () => ""
});

global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);

  const [{ content: prompt }, { content: userMessage }] = JSON.parse(options.body).messages;
  const upload = /assets\/uploads\/[a-f0-9]+\.png/.exec(userMessage)?.[0];
  const plan = {
    explanation: "Cambio de prueba.",
    changes: [{ file: "index.html", content: html("Desde el chat", upload) }],
    completedTasks: ["Cambiar encabezado y logo"],
    limitations: []
  };

  if (prompt.includes("agente de mantenimiento web")) return reply(plan);
  if (prompt.includes("Corrige una propuesta")) return reply(plan);
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) {
    return reply({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const { server } = require("../agente/server");
let browser;

async function main() {
  fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "img"));
  fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
  fs.writeFileSync(path.join(siteDir, "css/styles.css"), "h1 { color: navy; }");
  fs.writeFileSync(path.join(siteDir, "img/logo.png"), png);
  execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto(base + "/");

  console.log("\n--- Envío con imagen ---");
  await page.fill("#instruction", "Cambia el h1 y pon este logo");
  await page.setInputFiles("#image", { name: "logo.png", mimeType: "image/png", buffer: png });
  const sent = page.waitForRequest(request => request.url().endsWith("/api/change"));
  await page.click("#send");
  const images = JSON.parse((await sent).postData()).images;
  assert.equal(images.length, 1);
  assert.equal(images[0].name, "logo.png");
  assert.ok(Buffer.from(images[0].base64, "base64").equals(png), "la imagen viaja tal cual");

  // La primera respuesta, sea éxito o error: si falla, se ve el mensaje en vez de esperar al timeout.
  const first = page.locator(".msg.agente, .msg.error, .msg.aviso").first();
  await first.waitFor({ timeout: 30000 });
  assert.equal(await first.getAttribute("class"), "msg agente", await first.textContent());
  const link = page.locator("a.revisar");
  await link.waitFor({ timeout: 5000 });
  const href = await link.getAttribute("href");
  const id = /^\/review\/([^/]+)$/.exec(href)?.[1];
  assert.ok(id, `enlace inesperado: ${href}`);
  const state = JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"));
  assert.equal(state[id]?.status, "pending");
  console.log("✓ Aparece el enlace a /review/<id> y el id está pendiente en estado.json.");

  const uploaded = /assets\/uploads\/[a-f0-9]+\.png/.exec(git("show", `cambio/${id}:index.html`))?.[0];
  assert.ok(uploaded, "el HTML de la rama debe usar la imagen subida");
  assert.ok(Buffer.from(execFileSync("git", ["-C", siteDir, "show", `cambio/${id}:${uploaded}`])).equals(png));
  assert.equal(await page.inputValue("#instruction"), "", "tras el éxito se limpia la instrucción");
  assert.equal(await page.evaluate(() => document.querySelector("#image").files.length), 0, "y las imágenes");
  console.log("✓ La imagen subida quedó en la rama tal cual.");

  console.log("\n--- Instrucción vacía ---");
  let requests = 0;
  page.on("request", request => { if (request.url().endsWith("/api/change")) requests++; });
  const messages = await page.locator(".msg").count();
  await page.fill("#instruction", "   ");
  await page.click("#send");
  await page.waitForTimeout(300);
  assert.equal(requests, 0, "una instrucción vacía no llega al servidor");
  assert.equal(await page.locator(".msg").count(), messages);
  console.log("✓ Una instrucción vacía no se envía.");

  console.log("\n--- Error del servidor ---");
  fs.writeFileSync(path.join(siteDir, "borrador.html"), "<p>sin commit</p>");
  await page.fill("#instruction", "Otro cambio");
  await page.click("#send");
  const error = page.locator(".msg.error");
  await error.waitFor({ timeout: 30000 });
  assert.equal(
    await error.textContent(),
    "El sitio tiene cambios sin commit. Haz commit en el repo del sitio antes de continuar."
  );
  assert.equal(await page.locator("a.revisar").count(), 1, "el error no trae enlace de revisión");
  assert.equal(await page.isEnabled("#send"), true, "el botón vuelve a habilitarse");
  console.log("✓ El error del servidor (409) se muestra en la página.");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    global.fetch = originalFetch;
    await browser?.close();
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
