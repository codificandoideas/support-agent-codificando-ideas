// review.html, fase 3: orden en el celular y "No se pudo hacer".
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const BASE = "http://agente.test";
const REVIEW_HTML = fs.readFileSync(path.join(__dirname, "../agente/review.html"), "utf8");
const NOW = Date.parse("2026-01-10T12:00:00Z");
const pending = extra => ({
  id: "abc", status: "pending", instruction: "Cambia el color del botón", explanation: "Cambié el color.",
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
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => browser?.close());
