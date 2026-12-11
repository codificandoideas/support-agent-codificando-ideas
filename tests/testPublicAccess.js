// Acceso público detrás de proxy/túnel: Host y Origin públicos permitidos, contraseña en las rutas del operador.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "public-access-test-"));
const siteDir = path.join(tempRoot, "site");
fs.mkdirSync(siteDir);
fs.writeFileSync(path.join(siteDir, "index.html"), "<!DOCTYPE html><html><body><h1>Hola</h1></body></html>");

const TOKEN = "token-de-prueba-123456";
const PUBLIC = "https://agente.example.com";
Object.assign(process.env, {
  AGENT_SITE_DIR: siteDir,
  AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
  AGENT_PREVIEW_DIR: path.join(tempRoot, "previews"),
  AGENT_SCREENSHOT_DIR: path.join(tempRoot, "screenshots"),
  AGENT_PUBLIC_URL: PUBLIC,
  AGENT_TOKEN: TOKEN
});

const { server } = require("../agente/server");

// http.request deja fijar Host, como lo reenvía el proxy.
function call(method, urlPath, headers = {}, body = "") {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${server.address().port}${urlPath}`, { method, headers }, res => {
      let text = "";
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const host = { Host: "agente.example.com" };
const basic = password => ({ Authorization: `Basic ${Buffer.from(`cliente:${password}`).toString("base64")}` });

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const local = { Host: `127.0.0.1:${server.address().port}` };

  assert.equal((await call("GET", "/review/abc", { Host: "evil.example" })).status, 403);
  assert.equal((await call("GET", "/review/abc", host)).status, 200, "la revisión del cliente no pide contraseña");
  console.log("✓ El Host público se acepta, uno ajeno no.");

  for (const route of ["/", "/api/health", "/api/files"]) {
    const denied = await call("GET", route, host);
    assert.equal(denied.status, 401, route);
    assert.match(denied.headers["www-authenticate"], /^Basic/);
    assert.equal((await call("GET", route, { ...host, ...basic("mala") })).status, 401, route);
    // /api/health da 503 sin Ollama en la máquina de pruebas: lo que se prueba aquí es que la contraseña pasa.
    assert.ok([200, 503].includes((await call("GET", route, { ...host, ...basic(TOKEN) })).status), route);
  }
  // También en local: con AGENT_TOKEN el proxy llega desde 127.0.0.1 y no se distingue de un vecino.
  assert.equal((await call("GET", "/api/health", local)).status, 401);
  assert.ok([200, 503].includes((await call("GET", "/api/health", { ...local, Authorization: `Bearer ${TOKEN}` })).status));
  console.log("✓ Chat, health y archivos piden contraseña (Basic o Bearer).");

  const json = { "Content-Type": "application/json" };
  assert.equal((await call("POST", "/api/change", { ...host, ...json, Origin: PUBLIC }, "{}")).status, 401);
  const authed = await call("POST", "/api/change", { ...host, ...json, Origin: PUBLIC, Authorization: `Bearer ${TOKEN}` }, "{}");
  assert.equal(authed.status, 400, authed.text); // pasa Host, Origin y contraseña; falla solo por instrucción vacía
  const forged = await call("POST", "/api/change", { ...host, ...json, Origin: "https://evil.example", Authorization: `Bearer ${TOKEN}` }, "{}");
  assert.equal(forged.status, 403, "otro origen no pasa aunque el navegador tenga la contraseña");
  console.log("✓ POST /api/change exige contraseña y el origen público.");

  assert.equal((await call("POST", "/api/change/no-existe/approve", { ...host, Origin: PUBLIC })).status, 404, "aprobar no pide contraseña");
  assert.equal((await call("POST", "/api/change/no-existe/approve", { ...host, Origin: "https://evil.example" })).status, 403);
  console.log("✓ Aprobar/rechazar desde la página pública funciona sin contraseña y sigue bloqueando otros orígenes.");

  // El cliente (sin contraseña) ve qué se pidió y qué hizo el agente, pero no el código.
  fs.mkdirSync(process.env.AGENT_PREVIEW_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.AGENT_PREVIEW_DIR, "estado.json"), JSON.stringify({
    "abc-123": { status: "pending", branch: "cambio/abc-123", instruction: "Cambia el título", explanation: "Cambié el título.", modifiedFiles: ["index.html"], updatedAt: new Date().toISOString() },
    // Lo que antes devolvía el POST: solo con contraseña (no hay git aquí; "finished" es el modo directo).
    "def-456": { status: "finished", instruction: "Cambia el color", updatedAt: new Date().toISOString(),
      result: { success: true, applied: true, direct: true, explanation: "Hecho.", httpStatus: 200 } }
  }));
  const client = await call("GET", "/api/change/abc-123", host);
  assert.equal(client.status, 200, client.text);
  assert.equal(JSON.parse(client.text).explanation, "Cambié el título.");
  assert.equal(JSON.parse(client.text).diff, null, "el diff es solo para el equipo");
  const anonymous = await call("GET", "/api/change/def-456", host);
  assert.equal(anonymous.status, 200, anonymous.text);
  assert.equal(JSON.parse(anonymous.text).result, null, "sin contraseña no se expone el resultado");
  assert.equal(JSON.parse((await call("GET", "/api/change/def-456", { ...host, ...basic("mala") })).text).result, null);
  const team = await call("GET", "/api/change/def-456", { ...host, Authorization: `Bearer ${TOKEN}` });
  assert.equal(team.status, 200, team.text);
  assert.deepEqual(JSON.parse(team.text).result, { success: true, applied: true, direct: true, explanation: "Hecho.", httpStatus: 200 });
  assert.equal((await call("GET", "/logo.png", host)).status, 200, "el logo de la página de revisión es público");
  console.log("✓ El cliente ve el resumen del cambio, no el código ni el resultado (que sí ve el equipo con Bearer).");

  const review = await call("GET", "/review/abc-123", { ...host, "X-Forwarded-For": "203.0.113.9" });
  assert.equal(review.status, 200, "con AGENT_TOKEN el proxy sí puede reenviar");
  assert.equal(review.headers["referrer-policy"], "no-referrer");
  console.log("✓ La revisión no filtra su enlace secreto como Referer.");

  // estado.json dañado: 500 en rutas sin contraseña; el detalle (ruta del archivo) solo con contraseña.
  fs.writeFileSync(path.join(process.env.AGENT_PREVIEW_DIR, "estado.json"), "{roto");
  const errors = console.error;
  console.error = () => {};
  try {
    for (const [method, route] of [["GET", "/api/change/abc-123"], ["GET", "/preview/abc-123/"], ["POST", "/api/change/abc-123/approve"]]) {
      const anon = await call(method, route, { ...host, Origin: PUBLIC });
      assert.equal(anon.status, 500, route);
      assert.equal(JSON.parse(anon.text).error, "Error interno.", route);
      const owner = await call(method, route, { ...host, Origin: PUBLIC, Authorization: `Bearer ${TOKEN}` });
      assert.equal(owner.status, 500, route);
      assert.match(JSON.parse(owner.text).error, /estado\.json/, route);
    }
  } finally {
    console.error = errors;
  }
  assert.equal((await call("POST", "/api/change/abc-123/reject", { ...host, Origin: PUBLIC }, "no-json")).status, 400, "los 4xx no cambian");
  console.log("✓ Un 5xx sin contraseña solo dice \"Error interno.\"; con contraseña da el detalle.");

  // Sin AGENT_TOKEN (otro proceso: este ya lo tiene): un nginx mínimo reenvía en HTTP/1.0 sin cabeceras de proxy.
  const raw = spawnSync(process.execPath, ["-e", `
    const net = require("node:net");
    const { server } = require("./agente/server");
    const ask = version => new Promise((resolve, reject) => {
      const socket = net.connect(server.address().port, "127.0.0.1", () =>
        socket.write("GET /review/abc HTTP/" + version + "\\r\\nHost: 127.0.0.1:" + server.address().port + "\\r\\nConnection: close\\r\\n\\r\\n"));
      let text = "";
      socket.on("data", chunk => { text += chunk; }).on("end", () => resolve(text.split(" ")[1])).on("error", reject);
    });
    server.listen(0, "127.0.0.1", async () => { console.log(await ask("1.0"), await ask("1.1")); server.close(); });
  `], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, AGENT_TOKEN: "", AGENT_PUBLIC_URL: "" },
    encoding: "utf8"
  });
  assert.equal(raw.stdout.trim(), "403 200", raw.stderr);
  console.log("✓ Sin AGENT_TOKEN, HTTP/1.0 (nginx por defecto) da 403; HTTP/1.1 local sigue entrando.");

  const noToken = spawnSync(process.execPath, ["-e", "require('./agente/server')"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, AGENT_TOKEN: "corto" },
    encoding: "utf8"
  });
  assert.notEqual(noToken.status, 0);
  assert.match(noToken.stderr, /AGENT_TOKEN/);
  console.log("✓ Con AGENT_PUBLIC_URL y sin AGENT_TOKEN suficiente el agente no arranca.");

  // Bajo una ruta las llamadas absolutas /api/... de review.html y chat.html no llegarían al agente.
  const start = url => spawnSync(process.execPath, ["-e", "require('./agente/server')"], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, AGENT_PUBLIC_URL: url },
    encoding: "utf8"
  });
  for (const url of ["https://agente.example.com/clienteA/", "https://agente.example.com/?x=1", "https://agente.example.com/#a"]) {
    const withPath = start(url);
    assert.notEqual(withPath.status, 0, url);
    assert.match(withPath.stderr, /AGENT_PUBLIC_URL debe ser solo el origen, sin ruta/, url);
  }
  const localUrl = start("http://localhost:3000");
  assert.equal(localUrl.status, 0, localUrl.stderr);
  assert.doesNotMatch(localUrl.stderr, /AVISO: AGENT_PUBLIC_URL/, "localhost en http no avisa");
  assert.match(start("http://agente.example.com").stderr, /AVISO: AGENT_PUBLIC_URL/, "http con dominio avisa pero arranca");
  console.log("✓ AGENT_PUBLIC_URL con ruta no arranca; http://localhost arranca igual que antes.");
}

main()
  .then(() => console.log("\nRESULTADO: PRUEBA SUPERADA."))
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
