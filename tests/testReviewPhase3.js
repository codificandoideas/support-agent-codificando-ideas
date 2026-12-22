// review.html, fase 3: orden en el celular, "No se pudo hacer" y estado de la publicación (página con la API
// simulada; GET /api/change/:id con el servidor real sobre un estado.json armado a mano).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "review-fase3-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");
fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(path.join(siteDir, "index.html"), "<!DOCTYPE html><html><body><h1>Hola</h1></body></html>");
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
execFileSync("git", ["-C", siteDir, "add", "-A"]);
execFileSync("git", ["-C", siteDir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]);
const TOKEN = "token-de-prueba-123456";
Object.assign(process.env, {
  AGENT_SITE_DIR: siteDir,
  AGENT_PREVIEW_DIR: previewDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  OLLAMA_URL: "http://127.0.0.1:1/api/chat",
  OLLAMA_MODEL: "test-model",
  AGENT_TOKEN: TOKEN
});
delete process.env.AGENT_DIRECT_MODE;
delete process.env.AGENT_PUBLISH_CMD;
const { server } = require("../agente/server");
const auth = { Authorization: `Bearer ${TOKEN}` };
let base;
const get = async (id, headers = {}) => (await fetch(`${base}/api/change/${id}`, { headers })).json();
const publishAgain = async () => (await fetch(`${base}/api/publish`, { method: "POST", headers: auth })).json();
const ago = ms => new Date(Date.now() - ms).toISOString();
const HOUR = 3600 * 1000;

const BASE = "http://agente.test";
const REVIEW_HTML = fs.readFileSync(path.join(__dirname, "../agente/review.html"), "utf8");
const NOW = Date.parse("2026-01-10T12:00:00Z");
const pending = extra => ({
  id: "abc", previewId: "vista", status: "pending", instruction: "Cambia el color del botón", explanation: "Cambié el color.",
  modifiedFiles: ["index.html"], reason: null, result: null, diff: null,
  expiresAt: new Date(NOW + 7 * 24 * 3600 * 1000).toISOString(), ...extra
});

let browser;

// Igual que en testReviewPage.js, más el tamaño de pantalla.
async function open(html, url, handler, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ locale: "es-ES", timezoneId: "UTC", viewport });
  const page = await context.newPage();
  await page.clock.install({ time: NOW });
  const calls = [];
  await page.route("**/*", async route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== BASE) return route.abort();
    if (/^\/(preview|original)\//.test(requestUrl.pathname)) return route.fulfill({ contentType: "text/html", body: "<p>vista</p>" });
    if (!requestUrl.pathname.startsWith("/api/")) {
      return requestUrl.pathname.endsWith(".png") ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: "text/html", body: html });
    }
    calls.push(`${route.request().method()} ${requestUrl.pathname}`);
    return handler(route, requestUrl.pathname, route.request().method());
  });
  await page.goto(BASE + url);
  return { page, calls };
}

const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const MOBILE = { width: 390, height: 844 };
const y = async (page, selector) => (await page.locator(selector).boundingBox()).y;

async function main() {
  browser = await chromium.launch({ headless: true });

  console.log("\n--- Celular: la vista previa antes de Aceptar/Rechazar ---");
  let { page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending()), MOBILE);
  await page.locator("#approve:enabled").waitFor();
  assert.ok(await y(page, "#vista") < await y(page, "#approve"), "la vista previa va antes que los botones");
  assert.ok(await y(page, "#resumen") < await y(page, "#vista"), "lo que hicimos va antes que la vista previa");
  assert.equal(await page.isVisible('.grupo[aria-label="Pantalla"]'), false, "sin selector de pantalla");
  await page.context().close();
  console.log("✓ 390 px: estado, pedido, resumen, vista previa y luego los botones; sin selector de pantalla.");

  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending())));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.isVisible('.grupo[aria-label="Pantalla"]'), true);
  const aside = await page.locator("aside").boundingBox();
  assert.ok(aside.x + aside.width <= (await page.locator("#vista").boundingBox()).x, "columna lateral a la izquierda de la vista");
  assert.ok(await y(page, "#approve") < aside.y + aside.height, "los botones siguen en la columna lateral");
  await page.context().close();
  console.log("✓ 1280 px: columna lateral con los botones y selector de pantalla, como antes.");

  console.log("\n--- No se pudo hacer ---");
  const XSS = "<img src=x onerror=alert(1)>";
  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending({ limitations: [XSS] })), MOBILE));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.isVisible("#faltantes"), true);
  assert.equal(await page.locator("#faltantes img").count(), 0);
  assert.deepEqual(await page.locator("#limitaciones li").allTextContents(), [XSS]);
  assert.ok(await y(page, "#faltantes") < await y(page, "#approve"), "en el celular, antes de los botones");
  await page.context().close();
  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending())));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.isHidden("#faltantes"), true);
  await page.context().close();
  // También tras decidir: el cliente sigue viendo lo que quedó fuera.
  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending({ status: "approved", limitations: ["Sin formulario"] }))));
  await page.locator("#faltantes:not([hidden])").waitFor();
  await page.context().close();
  console.log("✓ Las limitaciones salen como texto, en cualquier estado; sin ninguna, la tarjeta no se ve.");

  console.log("\n--- GET /api/change/:id: published y publishing ---");
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const approvedAt = ago(3 * HOUR);
  fs.mkdirSync(previewDir, { recursive: true });
  fs.writeFileSync(path.join(previewDir, "estado.json"), JSON.stringify({
    subido: { status: "approved", instruction: "a", updatedAt: approvedAt, publish: { ok: true, at: ago(3 * HOUR), output: "ok" } },
    fallido: { status: "approved", instruction: "b", updatedAt: approvedAt, publish: { ok: false, at: ago(2 * HOUR), error: "host caído", output: "detalle del hosting" } },
    "sin-publicar": { status: "approved", instruction: "c", updatedAt: approvedAt },
    pendiente: { status: "pending", instruction: "d", updatedAt: ago(1000), publish: { ok: true, at: ago(4 * HOUR) } },
    "sin-resultado": { status: "rejected", instruction: "e", updatedAt: approvedAt, limitations: ["Sin formulario"] },
    ultimo: { status: "approved", instruction: "f", updatedAt: ago(HOUR) }
  }));
  assert.equal((await get("subido")).published, true);
  const failed = await get("fallido");
  assert.equal(failed.published, false);
  assert.equal(failed.publishing, false);
  assert.ok(!("error" in failed) && !("output" in failed), "sin error ni output");
  assert.ok(!/host caído|detalle del hosting/.test(JSON.stringify(failed)), "el error técnico no sale ni dentro de otro campo");
  assert.equal((await get("sin-publicar")).published, null);
  assert.equal((await get("pendiente")).published, null, "solo los aprobados");
  assert.ok((await get("pendiente")).ttlMs > 0, "ttlMs solo en los pendientes");
  assert.equal((await get("subido")).ttlMs, null);
  assert.deepEqual((await get("sin-resultado")).limitations, ["Sin formulario"], "respaldo sin result");

  process.env.AGENT_PUBLISH_CMD = "sleep 1";
  const slow = publishAgain();
  await new Promise(resolve => setTimeout(resolve, 400));
  const midway = await get("ultimo");
  assert.equal(midway.publishing, true);
  assert.equal(midway.published, null, "mientras sube no hay resultado");
  assert.equal((await get("subido")).publishing, false, "solo el que se está subiendo");
  assert.equal((await slow).published, true);
  const after = await get("ultimo");
  assert.equal(after.publishing, false);
  assert.equal(after.published, true);
  assert.equal((await get("fallido")).published, true, "el reintento correcto posterior subió también el aprobado anterior");
  delete process.env.AGENT_PUBLISH_CMD;
  console.log("✓ published true/false/null, publishing durante la subida, sin error ni output; un reintento correcto cubre a los anteriores.");

  console.log("\n--- Textos de la publicación en la página ---");
  for (const [extra, text] of [
    [{ published: true }, "¡Listo! El cambio ya está publicado en tu sitio."],
    [{ published: false }, "Aprobaste el cambio, pero aún no pudimos publicarlo en tu sitio. El equipo ya está avisado y lo resolverá."],
    [{ published: null }, "¡Listo! Aprobaste el cambio; lo publicaremos en tu sitio en breve."],
    [{ published: null, publishing: true }, "¡Listo! Aprobaste el cambio; lo estamos publicando en tu sitio."]
  ]) {
    ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending({ status: "approved", ...extra }))));
    await page.waitForFunction(expected => document.querySelector("#status").textContent === expected, text);
    await page.context().close();
  }
  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending({ status: "finished" }))));
  await page.waitForFunction(() => /No hay nada que revisar en este enlace/.test(document.querySelector("#status").textContent));
  assert.ok(!/finished/.test(await page.textContent("#status")));
  await page.context().close();
  console.log("✓ Publicado, falló la subida, aprobado sin dato, publicando y respaldo para un estado sin texto.");

  // Mientras sube, la página vuelve a preguntar a los 15 s.
  let uploads = 0;
  ({ page } = await open(REVIEW_HTML, "/review/abc", route =>
    json(route, 200, pending({ status: "approved", ...(uploads++ ? { published: true, publishing: false } : { published: null, publishing: true }) }))));
  await page.waitForFunction(() => /lo estamos publicando/.test(document.querySelector("#status").textContent));
  await page.clock.fastForward(15000);
  await page.waitForFunction(() => /ya está publicado/.test(document.querySelector("#status").textContent));
  await page.context().close();
  // 409 "ya fue aprobado": el GET dice si ya se publicó.
  let approvedElsewhere = false;
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "POST") { approvedElsewhere = true; return json(route, 409, { success: false, error: "El cambio ya fue aprobado." }); }
    return json(route, 200, approvedElsewhere ? pending({ status: "approved", published: true }) : pending());
  }));
  await page.locator("#approve:enabled").waitFor();
  await page.click("#approve");
  await page.click("#confirm-approve");
  await page.waitForFunction(() => /ya está publicado/.test(document.querySelector("#status").textContent));
  assert.equal(await page.isHidden("#acciones"), true);
  await page.context().close();
  console.log("✓ Publicando se actualiza solo; un 409 \"ya fue aprobado\" muestra si ya está publicado.");

  console.log("\n--- Contador según el plazo real ---");
  const MIN = 60000;
  for (const [left, poco] of [[50 * MIN, false], [10 * MIN, true]]) {
    ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending({ expiresAt: new Date(NOW + left).toISOString(), ttlMs: 60 * MIN }))));
    await page.locator("#timer:not([hidden])").waitFor();
    assert.equal(await page.locator("#timer.poco").count(), poco ? 1 : 0, `${left / MIN} min de 60`);
    await page.context().close();
  }
  // Rebase: el servidor renueva el plazo y el contador toma la fecha nueva.
  let rebased = false;
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "POST") {
      rebased = true;
      return json(route, 409, { success: false, error: "Tu sitio cambió mientras revisabas. Actualizamos la vista previa con la versión actual: revísala y vuelve a aceptar." });
    }
    return json(route, 200, pending({ ttlMs: 60 * MIN, expiresAt: new Date(NOW + (rebased ? 60 : 10) * MIN).toISOString() }));
  }));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.textContent("#timer"), "Caduca el 10 de enero de 2026 a las 12:10.");
  await page.click("#approve");
  await page.click("#confirm-approve");
  await page.waitForFunction(() => /13:00/.test(document.querySelector("#timer").textContent));
  assert.equal(await page.locator("#timer.poco").count(), 0, "con el plazo renovado ya no está en rojo");
  await page.context().close();
  console.log("✓ Rojo en el último cuarto del plazo; tras un rebase el contador toma el expiresAt nuevo.");

  console.log("\n--- Privacidad: enlaces decididos hace más de 7 días ---");
  const DAY = 24 * HOUR;
  fs.writeFileSync(path.join(previewDir, "estado.json"), JSON.stringify({
    viejo: { status: "approved", instruction: "Pon mi teléfono 555-1234", explanation: "x", modifiedFiles: ["index.html"], updatedAt: ago(8 * DAY), publish: { ok: true, at: ago(8 * DAY) } },
    reciente: { status: "approved", instruction: "Pon mi correo", updatedAt: ago(6 * DAY), publish: { ok: true, at: ago(6 * DAY) } },
    sinFecha: { status: "rejected", instruction: "Pon mi dirección", reason: "no" }
  }));
  const old = await get("viejo");
  assert.deepEqual(old, { id: "viejo", status: "approved", published: true, publishing: false, publishes: false });
  assert.equal((await get("viejo", auth)).instruction, "Pon mi teléfono 555-1234", "con Bearer se ve todo");
  const basic = { Authorization: `Basic ${Buffer.from(`cliente:${TOKEN}`).toString("base64")}` };
  assert.equal((await get("viejo", basic)).instruction, "Pon mi teléfono 555-1234", "con la contraseña se ve todo");
  assert.equal((await get("sinFecha")).instruction, undefined, "sin updatedAt también se recorta");
  assert.equal((await get("reciente")).instruction, "Pon mi correo", "a los 6 días todavía se ve");
  ({ page } = await open(REVIEW_HTML, "/review/viejo", route => json(route, 200, old)));
  await page.waitForFunction(() => /Por privacidad/.test(document.querySelector("#status").textContent));
  assert.equal(await page.textContent("#status"), "¡Listo! El cambio ya está publicado en tu sitio. Por privacidad, el detalle de este pedido ya no se muestra.");
  assert.equal(await page.isHidden("#pedido"), true);
  await page.context().close();
  ({ page } = await open(REVIEW_HTML, "/review/abc", route => json(route, 200, pending())));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.isVisible("#pedido"), true);
  assert.ok(!/privacidad/.test(await page.textContent("#status")));
  await page.context().close();
  console.log("✓ Sin contraseña, a los 8 días solo { id, status, published, publishing }; con Bearer, contraseña o a los 6 días, todo.");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    browser?.close();
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
