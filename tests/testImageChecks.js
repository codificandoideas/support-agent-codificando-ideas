// Imágenes rotas, deformadas u ocultas tras un cambio: Playwright real sobre una copia del fixture y Ollama simulado que aprueba.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const assert = require("node:assert/strict");

process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
let modelCalls = 0;
let lastPrompt = "";
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  modelCalls++;
  lastPrompt = options.body;
  const content = JSON.stringify({ approved: true, issues: [], review: "Todo bien.", verifiedTasks: [], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { inspectSite } = require("../agente/browser");
const { verifyChange } = require("../agente/changeVerifier");

// PNG gris válido de width x height (mismo formato que tests/fixtures/sitio/img/equipo.png).
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n >>> 0;
  });
  const crc = buffer => (buffer.reduce((c, byte) => crcTable[(c ^ byte) & 0xff] ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8 bits, escala de grises (tipo 0)
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0; // filtro "none" por fila
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

const FIXTURE = path.join(__dirname, "fixtures", "sitio");
const ORIGINAL_IMG = '<img src="img/equipo.png" alt="Nuestro equipo" width="40" height="30">';
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-checks-test-"));
const siteDir = path.join(tempRoot, "sitio");
const screenshotDir = path.join(tempRoot, "screenshots");

// Copia limpia del fixture con index.html editado; devuelve su inspección real.
async function inspect(stage, from = ORIGINAL_IMG, to = ORIGINAL_IMG) {
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  fs.writeFileSync(path.join(siteDir, "img", "equipo-nueva.png"), png(80, 62));
  fs.writeFileSync(path.join(siteDir, "img", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50" width="300" height="75"><rect width="200" height="50" fill="#888"/></svg>');
  const html = fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
  assert.ok(html.includes(from), `index.html no contiene ${from}`);
  fs.writeFileSync(path.join(siteDir, "index.html"), html.split(from).join(to));
  return inspectSite(stage, { siteDir, screenshotDir });
}

async function main() {
  const before = await inspect("before");
  const [image] = before.snapshot.images;
  assert.deepEqual([image.complete, image.naturalWidth, image.naturalHeight, image.width, image.height, image.visible], [true, 40, 30, 40, 30, true]);
  assert.equal(image.alt, "Nuestro equipo");
  console.log("✓ El snapshot guarda complete, medidas naturales y mostradas");

  const check = async (to, beforeInspection = before, from = ORIGINAL_IMG, instruction = "Cambia la imagen de servicios") => {
    const calls = modelCalls;
    const result = await verifyChange(instruction, beforeInspection, await inspect("after", from, to));
    assert.equal(modelCalls, calls + 1, "el modelo se consulta y aprueba: el rechazo es de la regla");
    return result;
  };

  // 1. Otra imagen válida de proporción parecida (80x62 mostrada a 40x30: 3% de diferencia).
  let result = await check('<img src="img/equipo-nueva.png" alt="Nuestro equipo" width="40" height="30">');
  assert.equal(result.approved, true, result.issues.join(" | "));
  assert.deepEqual(result.issues, []);
  assert.ok(!lastPrompt.includes("naturalWidth"), "las medidas de <img> no van al modelo");
  console.log("✓ Reemplazo por una imagen válida de proporción parecida: pasa");

  // SVG con otra proporción: el navegador lo encaja sin estirar.
  result = await check('<img src="img/logo.svg" alt="Nuestro equipo" width="40" height="30">');
  assert.equal(result.approved, true, result.issues.join(" | "));
  console.log("✓ SVG de otra proporción: no cuenta como deformado");

  // Una <img> nueva en un contenedor oculto antes de la existente: no es ocultar la que ya estaba.
  result = await check('<div style="display:none"><img src="img/equipo-nueva.png" alt="Menú"></div>' + ORIGINAL_IMG);
  assert.equal(result.approved, true, result.issues.join(" | "));
  console.log("✓ Imagen nueva en un contenedor oculto: no se rechaza como oculta");

  // 2. Ruta inexistente.
  result = await check('<img src="img/no-existe.png" alt="Nuestro equipo" width="40" height="30">');
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.startsWith("Imagen rota en index.html: img/no-existe.png")), result.issues.join(" | "));
  console.log("✓ Ruta inexistente: rechazada como rota");

  // 3. 40x30 mostrada a 300x30.
  result = await check('<img src="img/equipo.png" alt="Nuestro equipo" width="300" height="30">');
  assert.equal(result.approved, false);
  assert.deepEqual(result.issues, ["Imagen deformada en index.html: img/equipo.png se muestra a 300x30 pero es de 40x30; respeta su proporción (quita width o height, o usa object-fit: cover)."]);
  // object-fit: cover recorta en vez de estirar: no es deformación.
  result = await check('<img src="img/equipo.png" alt="Nuestro equipo" width="300" height="30" style="object-fit: cover">');
  assert.equal(result.approved, true, result.issues.join(" | "));
  console.log("✓ Proporción muy distinta: rechazada como deformada (object-fit: cover no)");

  // 4. width="0" y display:none.
  for (const to of ['<img src="img/equipo.png" alt="Nuestro equipo" width="0" height="30">',
    '<img src="img/equipo.png" alt="Nuestro equipo" width="40" height="30" style="display:none">']) {
    result = await check(to);
    assert.equal(result.approved, false, to);
    assert.deepEqual(result.issues, ["Imagen oculta en index.html: img/equipo.png se veía y ahora mide 0 o no es visible."]);
  }
  console.log("✓ width=\"0\" o display:none: rechazada como oculta");

  // 5. Imagen nueva rota (no había "antes" con qué compararla).
  result = await check(ORIGINAL_IMG + '<img src="img/otra.png" alt="Otra">');
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.startsWith("Imagen rota en index.html: img/otra.png")), result.issues.join(" | "));
  console.log("✓ Imagen nueva rota: rechazada");

  // 6. Ya estaba rota antes: un cambio de texto no se bloquea.
  const brokenImg = '<img src="img/no-existe.png" alt="Nuestro equipo" width="40" height="30">';
  const brokenBefore = await inspect("before", ORIGINAL_IMG, brokenImg);
  assert.equal(brokenBefore.snapshot.images[0].naturalWidth, 0);
  result = await check(brokenImg + "<p>Texto nuevo del cliente.</p>", brokenBefore, ORIGINAL_IMG, "Agrega el texto nuevo");
  assert.equal(result.approved, true, result.issues.join(" | "));
  assert.deepEqual(result.issues, []);
  console.log("✓ Imagen que ya estaba rota: no bloquea un cambio de texto");
}

main()
  .catch(error => {
    console.error("✗", error);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = originalFetch;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
