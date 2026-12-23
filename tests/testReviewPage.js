// review.html (y los errores/caducidad de chat.html) con la API simulada: archivos cambiados, "Caduca el",
// reintentos ante un 409 "en curso" y mensajes claros en vez de JSON crudo o stacks.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("playwright");

const BASE = "http://agente.test";
const REVIEW_HTML = fs.readFileSync(path.join(__dirname, "../agente/review.html"), "utf8");
const CHAT_HTML = fs.readFileSync(path.join(__dirname, "../agente/chat.html"), "utf8");
const NOW = Date.parse("2026-01-10T12:00:00Z");
const pending = extra => ({
  id: "abc", previewId: "vista", status: "pending", instruction: "Cambia el color del botón", explanation: "",
  modifiedFiles: ["css/styles.css"], reason: null, result: null, diff: null,
  expiresAt: new Date(NOW + 7 * 24 * 3600 * 1000).toISOString(), ...extra
});

let browser;

// Página con la API resuelta por handler(route, url, method); lo externo (fuentes) se corta.
async function open(html, url, handler) {
  const context = await browser.newContext({ locale: "es-ES", timezoneId: "UTC" });
  const page = await context.newPage();
  await page.clock.install({ time: NOW });
  const calls = [];
  await page.route("**/*", async route => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.origin !== BASE) return route.abort();
    // La vista previa es una página fija: con review.html dentro, el iframe se anidaría pidiendo /preview/vista/ sin fin.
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
const status = page => page.textContent("#status");

async function approve(page) {
  await page.click("#approve");
  await page.click("#confirm-approve");
}

async function main() {
  browser = await chromium.launch({ headless: true });

  console.log("\n--- Sin nombres de archivo para el cliente, y caducidad ---");
  let { page } = await open(REVIEW_HTML, "/review/abc", (route, url) => json(route, 200, pending()));
  await page.locator("#timer:not([hidden])").waitFor();
  assert.equal(await page.locator("#archivos").count(), 0, "el cliente no ve la lista de archivos");
  assert.equal(await page.isVisible("#resumen"), false, "sin explicación no hay resumen");
  assert.equal(await page.textContent("#timer"), "Caduca el 17 de enero de 2026 a las 12:00.");
  await page.context().close();
  console.log("✓ Sin lista de archivos y \"Caduca el 17 de enero de 2026 a las 12:00.\"");

  ({ page } = await open(REVIEW_HTML, "/review/abc", (route) =>
    json(route, 200, pending({ expiresAt: null, createdAt: "2026-01-09T08:30:00Z", modifiedFiles: ["index.html", "js/main.js"] }))));
  await page.locator("#timer:not([hidden])").waitFor();
  assert.equal(await page.textContent("#timer"), "Caduca el 16 de enero de 2026 a las 8:30.", "sin expiresAt: creación + 7 días");
  await page.context().close();
  console.log("✓ Sin expiresAt calcula creación + 7 días.");

  console.log("\n--- Piloto (sin AGENT_PUBLISH_CMD): no promete publicar ---");
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => method === "GET"
    ? json(route, 200, pending({ publishes: false }))
    : json(route, 200, { success: true, status: "approved", published: null })));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.textContent("#approve"), "Aprobar");
  assert.equal(await status(page), "Mira cómo queda y decide si lo apruebas.");
  await page.click("#approve");
  assert.equal(await page.textContent("#confirm-dialog h1"), "¿Aprobar el cambio?");
  assert.equal(await page.textContent("#confirm-approve"), "Sí, aprobar");
  await page.click("#confirm-approve");
  await page.waitForFunction(() => /Aprobado/.test(document.querySelector("#status").textContent));
  assert.equal(await status(page), "Aprobado. El equipo lo publicará en tu sitio.");
  assert.doesNotMatch(await page.innerText("body"), /publicaremos|Sí, publicar|Aceptar y publicar/);
  await page.context().close();
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => method === "GET"
    ? json(route, 200, pending({ publishes: true }))
    : json(route, 200, { success: true, status: "approved", published: null })));
  await page.locator("#approve:enabled").waitFor();
  assert.equal(await page.textContent("#approve"), "Aceptar y publicar");
  await approve(page);
  await page.waitForFunction(() => /publicaremos/.test(document.querySelector("#status").textContent));
  await page.context().close();
  console.log("✓ publishes=false: \"Aprobar\" y \"Aprobado. El equipo lo publicará en tu sitio.\"; publishes=true sigue igual.");

  console.log("\n--- 409 \"en curso\": reintenta cada 15 s hasta 120 veces (30 min) ---");
  let decisions = 0;
  let calls;
  ({ page, calls } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "GET") return json(route, 200, pending());
    decisions++;
    return json(route, 409, { success: false, error: "Ya hay un cambio en curso." });
  }));
  await page.locator("#approve:enabled").waitFor();
  await approve(page);
  await page.waitForFunction(() => /ocupado/.test(document.querySelector("#status").textContent));
  assert.match(await status(page), /^El agente está ocupado con otro cambio\. Tu decisión se enviará sola cuando termine; no cierres esta página\.$/);
  assert.equal(await page.isDisabled("#approve"), true, "mientras reintenta, no se puede volver a pulsar");
  await page.clock.fastForward(14000);
  assert.equal(decisions, 1, "no reintenta antes de 15 s");
  for (let i = 2; i <= 121; i++) {
    // El texto se borra para saber cuándo se procesó la respuesta (y quedó puesto el siguiente reintento).
    await page.evaluate(() => { document.querySelector("#status").textContent = ""; });
    await page.clock.fastForward(1000);
    await page.waitForFunction(() => /ocupado/.test(document.querySelector("#status").textContent));
    assert.equal(decisions, i, `intento ${i}`);
    if (i === 121) break;
    assert.equal(await page.isDisabled("#approve"), true, `sigue desactivado en el intento ${i}`);
    await page.clock.fastForward(14000);
  }
  await page.clock.fastForward(60000);
  await page.waitForTimeout(100);
  assert.equal(decisions, 121, "1 intento + 120 reintentos, y para");
  assert.equal(await status(page), "El agente sigue ocupado. Intenta de nuevo en unos minutos.");
  assert.equal(await page.isEnabled("#approve"), true, "al rendirse vuelve a dejar decidir");
  assert.ok(calls.every(call => call === "GET /api/change/abc" || call === "POST /api/change/abc/approve"));
  await page.context().close();
  console.log("✓ 1 intento + 120 reintentos cada 15 s; luego avisa y reactiva los botones.");

  decisions = 0;
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "GET") return json(route, 200, pending());
    return ++decisions < 3
      ? json(route, 409, { success: false, error: "Ya hay un cambio en curso." })
      : json(route, 200, { success: true, status: "approved", published: true });
  }));
  await page.locator("#approve:enabled").waitFor();
  await approve(page);
  await page.waitForFunction(() => /ocupado/.test(document.querySelector("#status").textContent));
  for (let i = 0; i < 2; i++) { await page.clock.fastForward(15000); await page.waitForTimeout(100); }
  await page.waitForFunction(() => /ya está publicado en tu sitio/.test(document.querySelector("#status").textContent));
  assert.equal(decisions, 3);
  await page.context().close();
  console.log("✓ Si en un reintento ya está libre, se aprueba.");

  const reasons = [];
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "GET") return json(route, 200, pending());
    reasons.push([url, route.request().postDataJSON()]);
    return reasons.length <= 6
      ? json(route, 409, { success: false, error: "Ya hay un cambio en curso." })
      : json(route, 200, { success: true, status: "rejected", reason: "El azul es muy oscuro" });
  }));
  await page.locator("#reject:enabled").waitFor();
  await page.click("#reject");
  await page.fill("#reason", "El azul es muy oscuro");
  await page.click("#reason-form button[type=submit]");
  await page.waitForFunction(() => /ocupado/.test(document.querySelector("#status").textContent));
  for (let i = 0; i < 6; i++) {
    await page.evaluate(() => { document.querySelector("#status").textContent = ""; });
    await page.clock.fastForward(15000);
    await page.waitForFunction(() => document.querySelector("#status").textContent);
  }
  assert.match(await status(page), /Tu comentario: “El azul es muy oscuro”/);
  assert.deepEqual(reasons, Array(7).fill(["/api/change/abc/reject", { reason: "El azul es muy oscuro" }]));
  await page.context().close();
  console.log("✓ Rechazar con motivo: tras 6 respuestas 409 se envía, con el mismo motivo en cada intento.");

  decisions = 0;
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
    if (method === "GET") return json(route, 200, pending({ explanation: "Cambié el color del botón. ".repeat(80) }));
    decisions++;
    return json(route, 409, { success: false, error: "Ya hay un cambio en curso." });
  }));
  await page.setViewportSize({ width: 375, height: 500 });
  await page.locator("#approve:enabled").waitFor();
  await approve(page);
  await page.waitForFunction(() => /ocupado/.test(document.querySelector("#status").textContent));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const scrollY = await page.evaluate(() => window.scrollY);
  assert.ok(scrollY > 500, `la página es larga y quedó al fondo (${scrollY})`);
  await page.clock.fastForward(15000);
  await page.waitForTimeout(200);
  assert.equal(decisions, 2, "hubo otro intento");
  assert.equal(await page.evaluate(() => window.scrollY), scrollY, "el reintento no mueve la pantalla");
  await page.context().close();
  console.log("✓ En el celular, los reintentos no mueven la pantalla.");

  console.log("\n--- Errores claros ---");
  const cases = [
    ["500 con stack", route => json(route, 500, { error: "TypeError: x is undefined\n    at decideChange (server.js:1)" })],
    ["502 del túnel en HTML", route => route.fulfill({ status: 502, contentType: "text/html", body: "<html>Bad gateway</html>" })],
    ["400 con JSON crudo", route => json(route, 400, { error: "Ollama respondió 400: {\"error\":\"x\"}" })]
  ];
  for (const [name, reply] of cases) {
    ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => method === "GET" ? json(route, 200, pending()) : reply(route)));
    await page.locator("#approve:enabled").waitFor();
    await approve(page);
    await page.waitForFunction(() => /falló/.test(document.querySelector("#status").textContent));
    assert.equal(await status(page), "Algo falló de nuestro lado. Intenta de nuevo en unos minutos; si sigue pasando, avísale al equipo.", name);
    assert.equal(await page.isEnabled("#approve"), true, name);
    await page.context().close();
  }
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => method === "GET" ? json(route, 200, pending()) : route.abort("internetdisconnected")));
  await page.locator("#approve:enabled").waitFor();
  await approve(page);
  await page.waitForFunction(() => /conexión/.test(document.querySelector("#status").textContent));
  await page.context().close();
  // Ya decidido en otra pestaña: estado final, sin botones ni fecha de caducidad.
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) =>
    method === "GET" ? json(route, 200, pending()) : json(route, 409, { success: false, error: "El cambio ya fue aprobado." })));
  await page.locator("#approve:enabled").waitFor();
  await approve(page);
  await page.waitForFunction(() => /Aprobaste/.test(document.querySelector("#status").textContent));
  assert.equal(await page.isHidden("#acciones"), true);
  assert.equal(await page.isHidden("#timer"), true);
  await page.context().close();
  // Rebasado sobre el sitio actual: se recarga la vista previa y se puede volver a aceptar.
  const REBASED = "Tu sitio cambió mientras revisabas. Actualizamos la vista previa con la versión actual: revísala y vuelve a aceptar.";
  ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) =>
    method === "GET" ? json(route, 200, pending()) : json(route, 409, { success: false, error: REBASED })));
  await page.locator("#approve:enabled").waitFor();
  // Espera la primera carga del iframe: así solo la recarga tras el 409 cumple el waitForRequest.
  while (!page.frames().some(frame => frame.url().endsWith("/preview/vista/"))) await page.waitForTimeout(50);
  const reloaded = page.waitForRequest(request => new URL(request.url()).pathname === "/preview/vista/", { timeout: 5000 });
  await approve(page);
  await page.waitForFunction(text => document.querySelector("#status").textContent === text, REBASED);
  assert.equal(await page.isEnabled("#approve"), true);
  await reloaded; // se vuelve a pedir la vista previa
  await page.context().close();
  console.log("✓ Un rebase recarga la vista previa y deja volver a aceptar.");
  // Errores de git del servidor: mensaje para el cliente, no "haz commit".
  for (const [error, expected] of [
    ["El sitio tiene cambios sin commit. Haz commit en el repo del sitio antes de continuar.", "No pudimos publicar por un problema técnico en tu sitio. Avísale al equipo para que lo revise."],
    ["El sitio no está en una rama (HEAD separado). Vuelve a main antes de continuar.", "No pudimos publicar por un problema técnico en tu sitio. Avísale al equipo para que lo revise."],
    ["El sitio cambió desde que se creó esta rama. Recházala y vuelve a pedir el cambio.", "Tu sitio cambió mientras revisabas. Rechaza este cambio y pídelo de nuevo."],
    ["El motivo debe ser texto de hasta 1000 caracteres.", "El motivo debe ser texto de hasta 1000 caracteres."]
  ]) {
    ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) =>
      method === "GET" ? json(route, 200, pending()) : json(route, method === "POST" && error.startsWith("El motivo") ? 400 : 409, { success: false, error })));
    await page.locator("#approve:enabled").waitFor();
    await approve(page);
    await page.waitForFunction(text => document.querySelector("#status").textContent === text, expected);
    await page.context().close();
  }
  // 5xx o red caída con la decisión ya aplicada: se vuelve a consultar y se muestra el estado real, no el error.
  for (const [fail, final, text] of [
    [route => json(route, 502, { error: "Bad gateway" }), { status: "approved" }, /Aprobaste el cambio/],
    [route => route.abort("internetdisconnected"), { status: "rejected", reason: "No me gusta" }, /Cambio rechazado/]
  ]) {
    let decided = false;
    ({ page } = await open(REVIEW_HTML, "/review/abc", (route, url, method) => {
      if (method === "GET") return json(route, 200, decided ? pending(final) : pending());
      decided = true;
      return fail(route);
    }));
    await page.locator("#approve:enabled").waitFor();
    await approve(page);
    await page.waitForFunction(re => re.test(document.querySelector("#status").textContent), text);
    assert.equal(await page.isHidden("#acciones"), true);
    await page.context().close();
  }
  console.log("✓ Un 5xx o sin red con la decisión ya aplicada muestra el estado final.");
  // Al cargar: 500 con JSON crudo y 200 con un cuerpo que no es JSON.
  for (const reply of [route => json(route, 500, { error: "ENOENT: {\"path\":\"/x\"}" }), route => route.fulfill({ status: 200, body: "no json" })]) {
    ({ page } = await open(REVIEW_HTML, "/review/abc", reply));
    await page.waitForFunction(() => /falló/.test(document.querySelector("#status").textContent));
    assert.equal(await page.isHidden("#acciones"), true);
    await page.context().close();
  }
  console.log("✓ 5xx, HTML, JSON crudo, stack y sin red dan mensajes claros; un 4xx del servidor se muestra tal cual.");

  console.log("\n--- chat.html ---");
  ({ page } = await open(CHAT_HTML, "/", (route, url, method) => {
    if (url === "/api/health") return json(route, 200, { siteDirectory: "/x/sitio" });
    if (method === "POST") return json(route, 202, { id: "c1" });
    return json(route, 200, { status: "finished", result: { success: false, error: "Ollama respondió 500: {\"error\":\"model crashed\"}" } });
  }));
  await page.fill("#instruction", "Cambia el título");
  await page.click("#send");
  await page.clock.fastForward(3000);
  await page.locator(".msg.error").waitFor();
  assert.equal(await page.textContent(".msg.error"), "Ocurrió un error interno del agente. Intenta de nuevo; si sigue pasando, revisa el registro del servidor.");
  await page.context().close();

  ({ page } = await open(CHAT_HTML, "/", (route, url, method) => {
    if (url === "/api/health") return json(route, 200, { siteDirectory: "/x/sitio" });
    if (method === "POST") return json(route, 202, { id: "c2" });
    return json(route, 200, { status: "finished", result: { success: true, applied: true, explanation: "Hecho.", reviewPath: "/review/c2", expiresAt: new Date(NOW + 7 * 24 * 3600 * 1000).toISOString() } });
  }));
  await page.fill("#instruction", "Cambia el título");
  await page.click("#send");
  await page.clock.fastForward(3000);
  await page.locator(".msg.agente").waitFor();
  assert.match(await page.textContent(".msg.agente"), /La vista previa caduca el 17 de enero de 2026 a las 12:00./);
  await page.context().close();

  ({ page } = await open(CHAT_HTML, "/", (route, url) =>
    url === "/api/health" ? json(route, 200, { siteDirectory: "/x/sitio" }) : route.abort("internetdisconnected")));
  await page.fill("#instruction", "Cambia el título");
  await page.click("#send");
  await page.locator(".msg.error").waitFor();
  assert.equal(await page.textContent(".msg.error"), "No se pudo conectar con el agente. Revisa que siga encendido e intenta de nuevo.");
  await page.context().close();
  console.log("✓ El chat oculta JSON crudo, avisa sin red y muestra \"caduca el <fecha>\".");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => browser?.close());
