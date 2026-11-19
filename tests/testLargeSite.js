// Sitio que supera MAX_FILES (40 páginas, límite bajado a 30): el modelo recibe solo la página nombrada
// (o index.html) y el CSS/JS que enlaza, y no puede editar otras. Ollama simulado y Playwright real.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "large-site-test-"));
const siteDir = path.join(tempRoot, "sitio");

let scenario = {};
let received = [];

const page = (title, head = "") => `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="UTF-8">
    <title>${title} | Mi Empresa</title>
    <link rel="stylesheet" href="css/styles.css">${head}
</head>
<body>
    <main>
        <h1>${title}</h1>
        <p>MARCA-${title.replace(/\s+/g, "-")}-FIN <a href="index.html">Inicio</a></p>
    </main>
</body>
</html>`;

const original = {
  "index.html": page("Bienvenida", "\n    <script src=\"js/app.js\"></script>"),
  "css/styles.css": "body { font-family: sans-serif; }\n",
  "css/extra-12.css": "h1 { color: navy; }\n",
  "css/no-usado.css": "p { color: red; }\n",
  "js/app.js": "console.log('app');\n",
  // Otro index.html en una subcarpeta: nombrar "index.html" no debe elegirlo.
  "blog/index.html": page("Blog")
};
for (let n = 1; n <= 40; n++) {
  // servicios-12 también enlaza su propio CSS (con ?v= y desde la raíz) y un CSS externo que no es del sitio.
  original[`servicios-${n}.html`] = page(`Servicio ${n}`, n === 12
    ? "\n    <link rel=\"stylesheet\" href=\"/css/extra-12.css?v=2\">\n    <link rel=\"stylesheet\" href=\"https://cdn.example.com/x.css\">"
    : "");
}

function readAll() {
  return Object.fromEntries(Object.keys(original).map(file => [file, fs.readFileSync(path.join(siteDir, file), "utf8")]));
}

function resetSite() {
  fs.rmSync(siteDir, { recursive: true, force: true });
  for (const [file, content] of Object.entries(original)) {
    fs.mkdirSync(path.dirname(path.join(siteDir, file)), { recursive: true });
    fs.writeFileSync(path.join(siteDir, file), content);
  }
  received = [];
}

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const [system, user] = JSON.parse(body).messages.map(message => message.content);
    let payload;
    if (system.includes("Eres un agente de mantenimiento web") || system.includes("Corrige una propuesta de cambios web")) {
      // Plan: "ARCHIVOS ACTUALES:\n{...}"; reparación: "ARCHIVOS ANTES:\n{...}\n\nPROPUESTA INCOMPLETA...".
      received.push(Object.keys(JSON.parse(/ARCHIVOS (?:ACTUALES|ANTES):\n(.*)/.exec(user)[1])));
      payload = { explanation: "Plan simulado.", changes: scenario.plan, completedTasks: [], limitations: [] };
    } else if (system.includes("Eres un revisor independiente")) {
      payload = { approved: true, issues: [], review: "ok" };
    } else if (system.includes("Eres un verificador independiente")) {
      payload = { approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] };
    } else {
      res.writeHead(500);
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { content: JSON.stringify(payload) } }));
  });
});

const edit = (file, from, to) => ({ file, edits: [{ find: from, replace: to }] });

(async () => {
  try {
    await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
    process.env.AGENT_SITE_DIR = siteDir;
    process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
    process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
    process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
    process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
    process.env.AGENT_PORT = "0";
    process.env.AGENT_MAX_FILES = "30";
    const { handleChange } = require("../agente/server");

    console.log("\n--- Página nombrada en un sitio grande ---");
    resetSite();
    scenario = { plan: [edit("servicios-12.html", "<h1>Servicio 12</h1>", "<h1>Servicio doce</h1>")] };
    let result = await handleChange("En servicios-12.html cambia el título Servicio 12 por Servicio doce.");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.deepEqual(result.modifiedFiles, ["servicios-12.html"]);
    assert.deepEqual(received[0], ["servicios-12.html", "css/styles.css", "css/extra-12.css"],
      "el modelo recibe solo servicios-12 (no servicios-1) y el CSS que enlaza");
    assert.match(fs.readFileSync(path.join(siteDir, "servicios-12.html"), "utf8"), /<h1>Servicio doce<\/h1>/);
    console.log("✓ 46 archivos: el modelo recibe servicios-12.html y su CSS, y el cambio se aplica.");

    console.log("\n--- Sin nombrar página: index.html ---");
    resetSite();
    scenario = { plan: [edit("index.html", "<h1>Bienvenida</h1>", "<h1>Hola</h1>")] };
    result = await handleChange("Cambia el título de la portada Bienvenida por Hola");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.deepEqual(received[0], ["index.html", "css/styles.css", "js/app.js"]);
    console.log("✓ Sin página nombrada recibe index.html con su CSS y JS.");

    console.log("\n--- Ruta con / delante y punto final; index.html de la raíz ---");
    resetSite();
    scenario = { plan: [edit("servicios-12.html", "<h1>Servicio 12</h1>", "<h1>Servicio doce</h1>")] };
    result = await handleChange("Cambia el título Servicio 12 por Servicio doce en /servicios-12.html.");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.deepEqual(received[0], ["servicios-12.html", "css/styles.css", "css/extra-12.css"]);
    resetSite();
    scenario = { plan: [edit("index.html", "<h1>Bienvenida</h1>", "<h1>Hola</h1>")] };
    result = await handleChange("En index.html cambia el título Bienvenida por Hola");
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.deepEqual(received[0], ["index.html", "css/styles.css", "js/app.js"], "blog/index.html no entra");
    console.log("✓ '/servicios-12.html.' elige esa página; 'index.html' solo el de la raíz.");

    console.log("\n--- El modelo edita una página que no recibió ---");
    resetSite();
    scenario = { plan: [edit("servicios-3.html", "<h1>Servicio 3</h1>", "<h1>Otro</h1>")] };
    result = await handleChange("En servicios-12.html cambia el título Servicio 12 por Servicio doce");
    assert.equal(result.applied, false);
    assert.match(result.message, /Ruta no permitida o inexistente: servicios-3\.html/);
    // Editor + primera reparación + su reintento: ninguno recibe otras páginas.
    const ctx = ["servicios-12.html", "css/styles.css", "css/extra-12.css"];
    assert.deepEqual(received, [ctx, ctx, ctx], "la reparación tampoco recibe otras páginas");
    assert.deepEqual(readAll(), original);
    console.log("✓ Se rechaza y el sitio queda igual.");

    console.log("\n--- Demasiadas páginas nombradas ---");
    resetSite();
    const many = Array.from({ length: 30 }, (_, i) => `servicios-${i + 1}.html`).join(", ");
    await assert.rejects(handleChange(`Cambia el pie en ${many}`),
      /sitio es grande \(46 archivos\).*supera.*Nombra en la solicitud una sola página, por ejemplo: "en servicios-1\.html cambia/);
    assert.equal(received.length, 0, "no se llama al modelo");
    assert.deepEqual(readAll(), original);
    console.log("✓ Si ni así cabe, el error dice qué página nombrar.");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
