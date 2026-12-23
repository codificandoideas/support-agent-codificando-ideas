// Guion 6: errores de archivo, cuerpos grandes y SIGTERM con un cambio directo en curso.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "server-robustness-test-"));
const previewDir = path.join(tempRoot, "previews");
process.env.AGENT_SITE_DIR = path.join(tempRoot, "site-inproc");
process.env.AGENT_PREVIEW_DIR = previewDir;
process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups-inproc");
process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
fs.mkdirSync(process.env.AGENT_SITE_DIR);

const { server } = require("../agente/server");

// Petición cruda: fetch no deja mandar un Content-Length que no coincide con el cuerpo.
function request(port, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers }, res => {
      let data = "";
      res.on("data", chunk => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
      res.on("error", reject);
    });
    req.on("error", reject);
    // Si el servidor deja de responder, la prueba falla en vez de colgar npm test.
    req.setTimeout(30000, () => req.destroy(new Error(`${method} ${urlPath} sin respuesta en 30 s`)));
    // Con un Content-Length mayor que el cuerpo, el servidor debe responder sin esperar el resto.
    req.end(body);
  });
}

const html = heading => `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><title>Prueba</title></head>
<body><main><h1>${heading}</h1></main></body>
</html>`;

function snapshot(dir) {
  const out = {};
  const walk = (current, prefix = "") => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) { out[rel + "/"] = ""; walk(path.join(current, entry.name), rel); }
      else out[rel] = fs.readFileSync(path.join(current, entry.name), "base64");
    }
  };
  walk(dir);
  return out;
}

async function inProcessChecks() {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  // Vista previa pendiente escrita a mano (sin git): servePreview solo mira estado.json y la carpeta.
  const id = "abc-123";
  fs.mkdirSync(path.join(previewDir, id), { recursive: true });
  // .png: el HTML y el CSS se leen enteros (reescriben rutas "/"); el resto va por stream.
  const target = path.join(previewDir, id, "foto.png");
  fs.writeFileSync(target, "png");
  fs.writeFileSync(path.join(previewDir, "estado.json"),
    JSON.stringify({ [id]: { status: "pending", updatedAt: new Date().toISOString() } }));

  // Determinista: el archivo se borra justo entre el stat de servePreview y la apertura del stream,
  // así el camino de 'error' del stream se recorre siempre (también como root, a diferencia de chmod 000).
  const originalCreateReadStream = fs.createReadStream;
  let streamOpened = false;
  fs.createReadStream = (file, ...args) => {
    if (file === fs.realpathSync(path.dirname(target)) + "/foto.png") {
      fs.rmSync(file);
      streamOpened = true;
    }
    return originalCreateReadStream(file, ...args);
  };
  try {
    const broken = await request(port, "GET", `/preview/${require("./changeResult").previewIdOf(id)}/foto.png`);
    assert.ok(streamOpened, "la prueba debe pasar por createReadStream");
    assert.equal(broken.status, 500);
  } finally {
    fs.createReadStream = originalCreateReadStream;
  }
  // 503 es el chequeo de Ollama (no hay); lo que se prueba es que el servidor sigue respondiendo.
  const health = await request(port, "GET", "/api/health");
  assert.ok([200, 503].includes(health.status), health.status);
  console.log("✓ Un archivo de vista previa borrado antes de servirse da 500 y el servidor sigue vivo.");

  const chat = await request(port, "GET", "/");
  assert.equal(chat.status, 200);
  assert.match(chat.body, /<html/i);
  console.log("✓ GET / sigue sirviendo chat.html.");

  const big = await request(port, "POST", "/api/change",
    // Connection: close: el socket queda a medio cuerpo y no debe reutilizarse para la siguiente petición.
    { "Content-Type": "application/json", "Content-Length": String(50 * 1024 * 1024), Connection: "close" }, "{");
  assert.equal(big.status, 413);
  assert.equal(JSON.parse(big.body).error, "La solicitud es demasiado grande.");
  console.log("✓ Content-Length de 50 MB recibe 413 sin leer el cuerpo.");

  // Cliente real (fetch) mandando el cuerpo entero: el 413 debe llegar, no un ECONNRESET.
  const realBody = Buffer.alloc(20 * 1024 * 1024, 0x20);
  for (let i = 0; i < 5; i++) {
    const real = await fetch(`http://127.0.0.1:${port}/api/change`, { method: "POST", body: realBody, signal: AbortSignal.timeout(30000) });
    assert.equal(real.status, 413);
  }
  // Sin Content-Length (chunked): el límite salta a mitad de lectura.
  const chunked = await fetch(`http://127.0.0.1:${port}/api/change`, {
    method: "POST", duplex: "half", signal: AbortSignal.timeout(30000),
    body: new ReadableStream({ start(c) { c.enqueue(realBody); c.close(); } })
  });
  assert.equal(chunked.status, 413);
  console.log("✓ fetch con un cuerpo real de 20 MB (con y sin Content-Length) recibe el 413.");

  const health2 = await request(port, "GET", "/api/health");
  assert.ok([200, 503].includes(health2.status), health2.status);

  server.closeAllConnections(); // las conexiones de los 413 esperan su destroy diferido
  await new Promise(resolve => server.close(resolve));
}

async function freePort() {
  const probe = http.createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function sigtermChecks() {
  const siteDir = path.join(tempRoot, "site");
  fs.mkdirSync(path.join(siteDir, "css"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "index.html"), html("Original"));
  fs.writeFileSync(path.join(siteDir, "css/styles.css"), "h1 { color: navy; }");
  const before = snapshot(siteDir);

  // Ollama simulado: edita y aprueba al momento; el verificador (ya con el sitio modificado) no responde nunca.
  let verifierReached;
  const reachedVerifier = new Promise(resolve => { verifierReached = resolve; });
  const reply = (res, data) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { content: JSON.stringify(data) } }));
  };
  const mock = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url.endsWith("/api/tags")) return res.end(JSON.stringify({ models: [{ name: "test-model" }] }));
      const [{ content: prompt }, { content: userMessage } = {}] = JSON.parse(body).messages;
      const upload = /assets\/uploads\/[a-f0-9]+\.png/.exec(userMessage || "")?.[0];
      if (prompt.includes("agente de mantenimiento web") || prompt.includes("Corrige una propuesta")) {
        return reply(res, {
          explanation: "ok",
          changes: [{ file: "index.html", content: html(`Nuevo <img src="${upload}" alt="logo">`) }],
          completedTasks: ["h1"],
          limitations: []
        });
      }
      if (prompt.includes("revisor independiente")) return reply(res, { approved: true, issues: [], review: "ok" });
      verifierReached(); // se queda colgada: el cambio sigue "en curso"
    });
  });
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));

  const port = await freePort();
  const child = spawn(process.execPath, ["agente/server.js"], {
    cwd: path.join(__dirname, ".."),
    env: {
      ...process.env,
      AGENT_SITE_DIR: siteDir,
      AGENT_DIRECT_MODE: "1",
      AGENT_EDIT_ONLY: "0",
      AGENT_PORT: String(port),
      AGENT_BACKUP_DIR: path.join(tempRoot, "backups"),
      AGENT_PREVIEW_DIR: path.join(tempRoot, "previews-child"),
      OLLAMA_URL: `http://127.0.0.1:${mock.address().port}/api/chat`,
      OLLAMA_MODEL: "test-model"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
  const timeout = (ms, what) => new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} tardó más de ${ms} ms.\n${output}`)), ms).unref());

  try {
    // Espera a que el hijo escuche.
    await Promise.race([
      (async () => {
        for (;;) {
          try { if ((await request(port, "GET", "/api/health")).status === 200) return; } catch {}
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      })(),
      timeout(20000, "El arranque del agente")
    ]);

    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
    const body = JSON.stringify({ instruction: "Cambia el h1 a Nuevo con el logo", images: [{ base64: png.toString("base64"), name: "logo.png" }] });
    request(port, "POST", "/api/change", { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, body)
      .catch(() => {}); // la conexión muere con el hijo
    await Promise.race([reachedVerifier, timeout(90000, "Llegar al verificador")]);

    assert.notDeepEqual(snapshot(siteDir), before, "el sitio debe estar modificado antes de la señal");
    child.kill("SIGTERM");
    const { code } = await Promise.race([exited, timeout(20000, "La salida tras SIGTERM")]);

    assert.equal(code, 0, output);
    assert.deepEqual(snapshot(siteDir), before, "el sitio debe quedar idéntico al original");
    assert.ok(!fs.existsSync(path.join(siteDir, "assets")), "no deben quedar imágenes subidas");
    assert.ok(!fs.existsSync(path.join(tempRoot, "previews-child", "agente.pid")), "agente.pid debe liberarse");
    console.log("✓ SIGTERM con un cambio directo en curso restaura el sitio, borra las subidas y sale con 0.");
  } finally {
    child.kill("SIGKILL");
    mock.closeAllConnections();
    mock.close();
  }
}

(async () => {
  try {
    await inProcessChecks();
    await sigtermChecks();
    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.exit(); // con un fallo a medias el servidor sigue escuchando: sin esto npm test se cuelga
  }
})();
