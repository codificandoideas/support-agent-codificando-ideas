// Tareas 2–4: cambio en rama git, vista previa y aprobación/rechazo.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const http = require("node:http");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "branch-preview-test-"));
const siteDir = path.join(tempRoot, "site");
const previewDir = path.join(tempRoot, "previews");

const git = (...args) => execFileSync("git", ["-C", siteDir, ...args], { encoding: "utf8" }).trim();
const html = (heading, logo = "img/logo.png") => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title><link rel="stylesheet" href="css/styles.css"></head>
<body><main><h1>${heading}</h1><img src="${logo}" alt="Logo"></main></body>
</html>`;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });
fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
fs.writeFileSync(path.join(siteDir, "css/styles.css"), "h1 { color: navy; }");
fs.mkdirSync(path.join(siteDir, "img"));
fs.writeFileSync(path.join(siteDir, "img/logo.png"), png);
execFileSync("git", ["init", "-q", "-b", "main", siteDir]);
git("add", "-A");
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");

process.env.AGENT_SITE_DIR = siteDir;
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

let nextHeading = "";
let verifierApproves = true;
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
  const upload = /assets\/uploads\/[a-f0-9]+\.(?:png|svg)/.exec(userMessage)?.[0];
  const plan = {
    explanation: "Cambio de prueba.",
    changes: [{ file: "index.html", content: html(nextHeading, upload) }],
    completedTasks: ["Cambiar encabezado"],
    limitations: []
  };

  if (prompt.includes("agente de mantenimiento web")) return reply(plan);
  if (prompt.includes("Corrige una propuesta")) return reply(plan);
  if (prompt.includes("revisor independiente")) return reply({ approved: true, issues: [], review: "ok" });
  if (prompt.includes("verificador independiente")) {
    return reply({
      approved: verifierApproves,
      issues: verifierApproves ? [] : ["No se ve el cambio."],
      review: "prueba",
      verifiedTasks: [],
      unverifiedTasks: []
    });
  }
  throw new Error("Prompt no reconocido: " + prompt.slice(0, 80));
};

const { server, cleanOrphanPreviews, updatePreviewLinks } = require("../agente/server");
const { waitChange, previewIdOf } = require("./changeResult");
let base;

async function call(method, urlPath, body, headers = {}) {
  const response = await originalFetch(base + urlPath, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
    redirect: "manual"
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  // POST /api/change responde 202 y sigue en segundo plano: se espera al resultado final.
  if (method === "POST" && urlPath === "/api/change" && response.status === 202) {
    const result = await waitChange(base, json.id);
    return { status: result.status, text: JSON.stringify(result.body), json: result.body };
  }
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    frame: response.headers.get("x-frame-options"),
    csp: response.headers.get("content-security-policy"),
    referrer: response.headers.get("referrer-policy"),
    text,
    json
  };
}

// fetch no deja cambiar Host; http.request sí (simula DNS rebinding).
function rawRequest(method, urlPath, headers = {}, body = "") {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${urlPath}`, { method, headers }, res => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const mainHTML = () => fs.readFileSync(path.join(siteDir, "index.html"), "utf8");
const branches = () => git("branch", "--list", "--format=%(refname:short)", "cambio/*");

async function requestChange(heading) {
  nextHeading = heading;
  return call("POST", "/api/change", { instruction: `Cambia el h1 a ${heading}` });
}

async function main() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  console.log("\n--- TAREA 2: cambio en rama ---");
  const first = await requestChange("Primero");
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.status, "pending_approval");
  const id = first.json.id;
  assert.equal(first.json.branch, `cambio/${id}`);
  assert.equal(first.json.previewUrl, `${base}/preview/${previewIdOf(id)}/`);
  assert.equal(mainHTML(), html("Original"), "main no debe cambiar sin aprobación");
  assert.match(git("log", "-1", "--format=%s", `cambio/${id}`), /^Cambio /);
  console.log("✓ El cambio quedó en su rama con commit y main sigue intacto.");

  verifierApproves = false;
  const failed = await requestChange("Fallido");
  verifierApproves = true;
  assert.equal(failed.status, 422, failed.text);
  assert.equal(branches(), `cambio/${id}`, "la rama fallida debe borrarse");
  assert.deepEqual(fs.readdirSync(previewDir).sort(), [id, "estado.json", "historial.jsonl"].sort());
  const failedLine = JSON.parse(fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").at(-1));
  assert.equal(failedLine.status, "failed", "el fallo queda en el historial");
  assert.equal(failedLine.instruction, "Cambia el h1 a Fallido");
  console.log("✓ Si la verificación falla se borran worktree y rama.");

  console.log("\n--- TAREA 3: vista previa ---");
  const page = await call("GET", `/preview/${previewIdOf(id)}/`);
  assert.equal(page.status, 200);
  assert.match(page.type, /text\/html/);
  assert.match(page.text, /Primero/);
  const css = await call("GET", `/preview/${previewIdOf(id)}/css/styles.css?v=1`);
  assert.equal(css.status, 200);
  assert.match(css.type, /text\/css/);
  assert.equal((await call("GET", `/preview/${previewIdOf(id)}`)).status, 301);
  // Antes/después: /original/<id>/ sirve el sitio publicado (sin el cambio) con el mismo sandbox.
  const original = await call("GET", `/original/${previewIdOf(id)}/`);
  assert.equal(original.status, 200);
  assert.match(original.text, /Original/);
  assert.doesNotMatch(original.text, /Primero/);
  assert.match(original.csp, /sandbox/);
  assert.equal(original.referrer, "no-referrer");
  assert.equal((await call("GET", `/preview/${previewIdOf(id)}/`)).referrer, "no-referrer", "los enlaces del sitio no se llevan el id secreto");
  assert.equal((await call("GET", `/original/${previewIdOf(id)}/.git/config`)).status, 404);
  // Archivos sin versionar del sitio vivo (notas, backups) no se sirven; lo versionado y sus carpetas sí.
  fs.writeFileSync(path.join(siteDir, "notas.txt"), "privado");
  assert.equal((await call("GET", `/original/${previewIdOf(id)}/notas.txt`)).status, 404);
  assert.equal((await call("GET", `/original/${previewIdOf(id)}/`)).status, 200);
  assert.equal((await call("GET", `/original/${previewIdOf(id)}/css`)).status, 301);
  fs.unlinkSync(path.join(siteDir, "notas.txt"));
  assert.equal((await call("GET", "/original/no-existe/")).status, 404);

  // A1: aunque estén en el sitio (y versionados), código fuente e internos no se sirven; lo estático sí.
  const internals = ["config.php", "dump.sql", ".env", "index.html.bak", "package.json", "composer.json"];
  const statics = ["extra.css", "foto.png", "productos.json"];
  for (const name of [...internals, ...statics]) {
    fs.writeFileSync(path.join(previewDir, id, name), "x");
    fs.writeFileSync(path.join(siteDir, name), "x");
  }
  git("add", "-f", "--", ...internals, ...statics);
  for (const kind of ["preview", "original"]) {
    for (const name of internals) assert.equal((await call("GET", `/${kind}/${previewIdOf(id)}/${name}`)).status, 404, `${kind} ${name}`);
    for (const name of statics) assert.equal((await call("GET", `/${kind}/${previewIdOf(id)}/${name}`)).status, 200, `${kind} ${name}`);
  }
  assert.match((await call("GET", `/preview/${previewIdOf(id)}/foto.png`)).type, /image\/png/);
  git("rm", "-q", "--cached", "--", ...internals, ...statics);
  for (const name of [...internals, ...statics]) {
    fs.unlinkSync(path.join(previewDir, id, name));
    fs.unlinkSync(path.join(siteDir, name));
  }
  console.log("✓ La vista previa y el original no sirven .php, .sql, .env ni backups; sí .css e imágenes.");

  // S3: el id de la vista previa solo sirve para ver; el que aprueba no abre la vista previa ni sale en su dirección.
  const viewId = (await call("GET", `/api/change/${id}`)).json.previewId;
  assert.equal(viewId, previewIdOf(id));
  assert.equal((await call("GET", `/api/change/${viewId}`)).status, 404);
  for (const action of ["approve", "reject"]) assert.equal((await call("POST", `/api/change/${viewId}/${action}`)).status, 404, action);
  assert.equal((await call("GET", `/review/${viewId}`)).status, 404);
  assert.equal((await call("GET", `/review/${id}`)).status, 200);
  for (const kind of ["preview", "original"]) assert.equal((await call("GET", `/${kind}/${id}/`)).status, 404, `${kind} con el id que aprueba`);

  // Lo que ve un script de terceros del sitio, en la página de revisión real y en las dos versiones.
  const browser = await require("playwright").chromium.launch({ headless: true });
  try {
    const tab = await browser.newPage();
    await tab.goto(`${base}/review/${id}`);
    for (const kind of ["preview", "original"]) {
      await tab.click(`[data-modo=${kind}]`);
      let frame;
      while (!(frame = tab.frames().find(item => item.url().includes(`/${kind}/`)))) await tab.waitForTimeout(50);
      await frame.waitForLoadState();
      const seen = await frame.evaluate(() => {
        const read = get => { try { return String(get()); } catch (error) { return error.name; } };
        return {
          parent: read(() => window.parent.location.href), top: read(() => window.top.location.href),
          parentDocument: read(() => window.parent.document.URL), frameElement: read(() => window.frameElement),
          storage: read(() => localStorage.length), opener: read(() => window.opener), cookie: read(() => document.cookie), referrer: document.referrer,
          rest: [location.href, document.baseURI, window.name, ...location.ancestorOrigins,
            ...performance.getEntries().map(entry => entry.name), document.documentElement.outerHTML].join("\n")
        };
      });
      assert.ok(seen.rest.includes(viewId), "la prueba lee la página de verdad");
      assert.ok(!JSON.stringify(seen).includes(id), `el sitio en /${kind}/ no puede leer el id que aprueba: ${JSON.stringify(seen)}`);
      for (const key of ["parent", "top", "parentDocument", "storage"]) assert.equal(seen[key], "SecurityError", key);
      assert.equal(seen.referrer, "");
      // Preguntar por postMessage no obtiene respuesta de la página de revisión.
      const answers = await frame.evaluate(() => new Promise(resolve => {
        const got = [];
        addEventListener("message", event => got.push(event.data));
        window.parent.postMessage("id", "*");
        setTimeout(() => resolve(got), 300);
      }));
      assert.deepEqual(answers, []);
    }
  } finally {
    await browser.close();
  }
  console.log("✓ S3: el sitio en la vista previa no puede leer el id que aprueba, y con el suyo no se decide nada.");

  // Al actualizar: un pendiente guardado con el enlace viejo lo cambia por el nuevo sin alargar el plazo.
  const savedState = path.join(previewDir, "estado.json");
  const beforeUpdate = fs.readFileSync(savedState, "utf8");
  fs.writeFileSync(savedState, beforeUpdate.replaceAll(viewId, id));
  updatePreviewLinks();
  assert.deepEqual(JSON.parse(fs.readFileSync(savedState, "utf8")), JSON.parse(beforeUpdate));
  assert.ok(beforeUpdate.includes(`${base}/preview/${viewId}/`));
  console.log("✓ S3: los enlaces de los cambios ya pendientes se actualizan al arrancar; el viejo da 404.");

  assert.match(page.csp, /^sandbox /, "la vista previa debe ir en sandbox");
  for (const origin of ["null", "http://evil.example"]) {
    const forged = await call("POST", `/api/change/${id}/approve`, null, { Origin: origin });
    assert.equal(forged.status, 403, `Origin ${origin}`);
  }
  assert.equal(mainHTML(), html("Original"), "un origen ajeno no puede aprobar");

  fs.symlinkSync("/etc/hostname", path.join(previewDir, id, "fuga.html"));
  for (const bad of [
    `/preview/${previewIdOf(id)}/%2e%2e/%2e%2e/etc/passwd`,
    `/preview/${previewIdOf(id)}/..%2f..%2fetc%2fpasswd`,
    `/preview/${previewIdOf(id)}/.git`,
    `/preview/${previewIdOf(id)}/fuga.html`,
    `/preview/${previewIdOf(id)}/no-existe.html`,
    "/preview/no-existe/",
    "/preview/../estado.json"
  ]) {
    assert.equal((await call("GET", bad)).status, 404, bad);
  }
  fs.unlinkSync(path.join(previewDir, id, "fuga.html"));
  console.log("✓ La vista previa sirve el sitio y bloquea rutas fuera del worktree.");

  console.log("\n--- TAREA 4: aprobación ---");
  const approved = await call("POST", `/api/change/${id}/approve`);
  assert.equal(approved.status, 200, approved.text);
  assert.equal(mainHTML(), html("Primero"), "main debe recibir el cambio aprobado");
  assert.equal(branches(), "");
  assert.equal(fs.existsSync(path.join(previewDir, id)), false);
  assert.equal((await call("GET", `/preview/${previewIdOf(id)}/`)).status, 404);
  assert.equal((await call("POST", `/api/change/${id}/approve`)).status, 409);
  assert.equal((await call("GET", `/original/${previewIdOf(id)}/`)).status, 404, "el original solo se ve mientras está pendiente");
  const history = fs.readFileSync(path.join(previewDir, "historial.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(history.at(-1).id, id);
  assert.equal(history.at(-1).status, "approved");
  assert.equal(history.at(-1).explanation, "Cambio de prueba.");
  assert.equal(history.at(-1).commit, git("rev-parse", "HEAD"), "el historial apunta al commit publicado");
  console.log("✓ Aprobar fusiona en main, limpia la rama y queda en el historial del equipo.");

  const second = await requestChange("Segundo");
  assert.equal(second.status, 200, second.text);
  const rejected = await call("POST", `/api/change/${second.json.id}/reject`, { reason: "  No me gusta el color  " });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal((await call("GET", `/api/change/${second.json.id}`)).json.reason, "No me gusta el color");
  assert.equal(mainHTML(), html("Primero"), "rechazar no toca main");
  assert.equal(branches(), "");
  console.log("✓ Rechazar borra la rama sin tocar main.");

  const third = await requestChange("Tercero");
  // main avanzó en el mismo archivo que toca el cambio (otro en otro archivo se rebasa: testApproval.js).
  fs.writeFileSync(path.join(siteDir, "index.html"), html("Primero") + "\n");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "main avanzó");
  const stale = await call("POST", `/api/change/${third.json.id}/approve`);
  assert.equal(stale.status, 409, stale.text);
  assert.equal(mainHTML(), html("Primero") + "\n");
  assert.equal((await call("POST", `/api/change/${third.json.id}/reject`)).status, 200);
  console.log("✓ Una rama desactualizada no se fusiona.");

  assert.equal((await call("POST", "/api/change/no-existe/approve")).status, 404);
  assert.equal(JSON.parse(fs.readFileSync(path.join(previewDir, "estado.json"), "utf8"))[id].status, "approved");
  console.log("✓ Estado guardado en estado.json.");

  console.log("\n--- Imagen nueva y página de aprobación ---");
  assert.equal((await call("POST", "/api/change", { instruction: "x", image: { base64: "aG9sYQ==" } })).status, 400);
  assert.equal(branches(), "");

  nextHeading = "Con imagen";
  const withImage = await call("POST", "/api/change", {
    instruction: "Cambia el logo por esta imagen",
    image: { base64: png.toString("base64") }
  });
  assert.equal(withImage.status, 200, withImage.text);
  const imageId = withImage.json.id;
  assert.equal(withImage.json.reviewUrl, `${base}/review/${imageId}`);

  const uploaded = /assets\/uploads\/[a-f0-9]+\.png/.exec((await call("GET", `/preview/${previewIdOf(imageId)}/`)).text)?.[0];
  assert.ok(uploaded, "la vista previa debe usar la imagen subida");
  const servedImage = await call("GET", `/preview/${previewIdOf(imageId)}/${uploaded}`);
  assert.equal(servedImage.status, 200);
  assert.equal(servedImage.type, "image/png");
  assert.equal(fs.existsSync(path.join(siteDir, uploaded)), false, "la imagen no llega a main sin aprobar");
  console.log("✓ La imagen subida queda solo en la rama y la vista previa la muestra.");

  const review = await call("GET", `/review/${imageId}`);
  assert.equal(review.status, 200);
  assert.match(review.type, /text\/html/);
  assert.equal(review.frame, "DENY");
  assert.equal(review.referrer, "no-referrer", "el id secreto no sale como Referer");
  assert.match(review.text, /Aceptar y publicar/);
  const info = await call("GET", `/api/change/${imageId}`);
  assert.equal(info.json.status, "pending");
  assert.equal(info.json.instruction, "Cambia el logo por esta imagen");
  assert.equal(info.json.explanation, "Cambio de prueba.", "el cliente ve lo que hizo el agente");
  assert.match(info.json.diff, /^\+.*Con imagen/m, "la página de revisión debe mostrar el código que cambia");
  assert.deepEqual(info.json.modifiedFiles, ["index.html"], "la revisión debe saber qué páginas cambiaron");
  assert.equal((await call("GET", `/preview/${previewIdOf(imageId)}/css`)).status, 301, "una subcarpeta sin barra redirige a carpeta/");
  assert.equal((await call("GET", "/api/change/no-existe")).status, 404);
  console.log("✓ Página de aprobación y estado del cambio disponibles.");

  console.log("\n--- Sitio con cambios sin commit ---");
  fs.writeFileSync(path.join(siteDir, "borrador.html"), "<p>sin commit</p>");
  assert.equal((await requestChange("Sucio")).status, 409);
  assert.equal((await call("POST", `/api/change/${imageId}/approve`)).status, 409);
  assert.equal((await call("GET", `/api/change/${imageId}`)).json.status, "pending");
  fs.unlinkSync(path.join(siteDir, "borrador.html"));
  console.log("✓ Con cambios sin commit no se crean ni se aprueban ramas.");

  assert.equal((await call("POST", `/api/change/${imageId}/approve`)).status, 200);
  assert.equal(mainHTML(), html("Con imagen", uploaded));
  assert.ok(fs.readFileSync(path.join(siteDir, uploaded)).equals(png));
  console.log("✓ Al aprobar, la imagen y el HTML llegan a main.");

  console.log("\n--- Diff con un SVG grande ---");
  // ~1.5 MB en muchas líneas: volcado al diff pasaría el maxBuffer de 1 MB de execFileSync.
  const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">\n${'<rect width="1" height="1" fill="#000"/>\n'.repeat(37000)}</svg>`;
  assert.ok(bigSvg.length > 1.4 * 1024 * 1024);
  nextHeading = "Con SVG";
  const withSvg = await call("POST", "/api/change", {
    instruction: "Cambia el logo por este SVG",
    images: [{ name: "logo.svg", base64: Buffer.from(bigSvg).toString("base64") }]
  });
  assert.equal(withSvg.status, 200, withSvg.text);
  const svgInfo = await call("GET", `/api/change/${withSvg.json.id}`);
  assert.equal(svgInfo.status, 200, svgInfo.text);
  const svgPath = /assets\/uploads\/[a-f0-9]+\.svg/.exec(svgInfo.json.diff)?.[0];
  assert.ok(svgPath, "el diff debe nombrar el SVG subido");
  assert.match(svgInfo.json.diff, new RegExp(`^Imagen subida: ${svgPath}$`, "m"));
  assert.doesNotMatch(svgInfo.json.diff, /<rect/, "el contenido del SVG no va en el diff");
  assert.match(svgInfo.json.diff, /^\+.*Con SVG/m, "el HTML sí va en el diff");
  assert.equal((await call("POST", `/api/change/${withSvg.json.id}/reject`)).status, 200);
  console.log("✓ Un SVG grande se lista como imagen subida y el diff responde 200.");

  console.log("\n--- Riesgos corregidos ---");
  const evilHost = `evil.example:${server.address().port}`;
  assert.equal(await rawRequest("POST", `/api/change/${imageId}/reject`, { Host: evilHost, Origin: `http://${evilHost}` }), 403);
  assert.equal(await rawRequest("GET", `/api/change/${imageId}`, { Host: evilHost }), 403);
  // 503: aquí no hay Ollama; lo que importa es que el Host local pasa (no 403).
  assert.ok([200, 503].includes(await rawRequest("GET", "/api/health", { Host: `localhost:${server.address().port}` })));
  // Sin AGENT_TOKEN, una cabecera de proxy delata que la petición no es local: no se la trata como el operador.
  for (const name of ["X-Forwarded-For", "X-Real-IP", "Forwarded", "CF-Connecting-IP", "Via"]) {
    assert.equal(await rawRequest("GET", `/review/${imageId}`, { [name]: "203.0.113.9" }), 403, name);
  }
  assert.equal(await rawRequest("GET", `/review/${imageId}`), 200);
  console.log("✓ DNS rebinding bloqueado: solo se aceptan 127.0.0.1 y localhost.");

  assert.equal(await rawRequest("POST", "/api/change", { "Content-Type": "application/json" }, "{mal"), 400);
  assert.equal(await rawRequest("POST", "/api/change", { "Content-Type": "application/json" }, "null"), 400);
  console.log("✓ JSON inválido devuelve 400.");

  const pending = await requestChange("Pendiente");
  assert.equal(pending.status, 200, pending.text);
  const nosniff = await originalFetch(`${base}/preview/${previewIdOf(pending.json.id)}/`);
  assert.equal(nosniff.headers.get("x-content-type-options"), "nosniff");
  console.log("✓ La vista previa envía nosniff.");

  git("worktree", "add", "-q", "-b", "cambio/huerfano-1", path.join(previewDir, "huerfano-1"), "HEAD");
  git("branch", "cambio/solo-rama");
  fs.mkdirSync(path.join(previewDir, "carpeta-suelta"));
  assert.deepEqual(cleanOrphanPreviews().sort(), ["carpeta-suelta", "huerfano-1", "solo-rama"]);
  assert.equal(branches(), `cambio/${pending.json.id}`, "el cambio pendiente debe sobrevivir");
  assert.deepEqual(fs.readdirSync(previewDir).sort(), [pending.json.id, "estado.json", "historial.jsonl"].sort());
  assert.equal((await call("GET", `/preview/${previewIdOf(pending.json.id)}/`)).status, 200);
  console.log("✓ Al arrancar se borran ramas y carpetas huérfanas, no las pendientes.");

  assert.equal(fs.existsSync(path.join(previewDir, "estado.json.tmp")), false);
  console.log("✓ estado.json se escribe sin dejar temporales.");

  console.log("\n--- Limpieza y estado dañado ---");
  const stateFile = path.join(previewDir, "estado.json");
  const readState = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const daysAgo = days => new Date(Date.now() - days * 86400000).toISOString();

  // Un pendiente de hace 8 días caduca; un aprobado de hace 31 días sale del historial.
  const state = readState();
  state[pending.json.id].updatedAt = daysAgo(8);
  state[id].updatedAt = daysAgo(31);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  // Vencido pero aún sin limpiar: ya no se ve ni se decide.
  assert.equal((await call("GET", `/api/change/${pending.json.id}`)).json.status, "expired");
  assert.equal((await call("GET", `/preview/${previewIdOf(pending.json.id)}/`)).status, 404);
  const expiredApprove = await call("POST", `/api/change/${pending.json.id}/approve`);
  assert.equal(expiredApprove.status, 409);
  assert.equal(expiredApprove.json.error, "El cambio caducó; pídelo de nuevo");
  assert.equal(branches(), `cambio/${pending.json.id}`, "aprobar uno vencido no fusiona nada");
  assert.deepEqual(cleanOrphanPreviews(), [pending.json.id]);
  assert.equal(branches(), "");
  assert.equal(readState()[pending.json.id].status, "expired");
  assert.equal(readState()[id], undefined);
  assert.equal((await call("GET", `/preview/${previewIdOf(pending.json.id)}/`)).status, 404);
  assert.match((await call("POST", `/api/change/${pending.json.id}/approve`)).json.error, /caducar/);
  console.log("✓ Los pendientes caducan a las 72 h y el historial se recorta a 30 días.");

  // estado.json dañado: error claro, sin borrar nada y sin tumbar el servidor.
  fs.writeFileSync(stateFile, "{dañado");
  assert.throws(() => cleanOrphanPreviews(), /está dañado/);
  assert.equal((await call("GET", `/api/change/${imageId}`)).status, 500);
  assert.equal((await call("GET", `/preview/${previewIdOf(imageId)}/`)).status, 500);
  const damaged = await call("GET", "/api/health");
  assert.equal(damaged.status, 503, "con estado.json dañado ningún cambio puede guardarse");
  assert.match(damaged.text, /estado.json está dañado/);
  assert.equal(fs.readFileSync(stateFile, "utf8"), "{dañado", "no se debe sobrescribir");
  console.log("✓ Con estado.json dañado hay error claro y no se pierde nada.");
}

main()
  .then(() => console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS."))
  .catch(error => {
    console.error("\nPRUEBA FALLIDA:", error);
    process.exitCode = 1;
  })
  .finally(() => {
    global.fetch = originalFetch;
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });
