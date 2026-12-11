// Benchmark con el modelo REAL (no va en runAll): cambios típicos sobre una copia del sitio de 4 páginas.
// Uso: node tests/benchGemma.js [--parallel N] [--only 1,4,7]
// Cada caso corre en su propio proceso y su propia copia del sitio (modo directo); N casos a la vez simulan N clientes.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const FIXTURE_SIMPLE = path.join(__dirname, "fixtures", "sitio");
const PAGES = ["index.html", "servicios.html", "contacto.html", "blog/post.html"];
const has = (text, ...parts) => parts.every(part => text.includes(part));

const edit = (siteDir, file, change) => fs.writeFileSync(path.join(siteDir, file), change(fs.readFileSync(path.join(siteDir, file), "utf8")));
const servicesCheck = f => has(f["servicios.html"], "Diseño web, tiendas en línea y soporte.");
const phoneCheck = f => PAGES.every(p => has(f[p], "555-9876", "tel:5559876") && !f[p].includes("1234"));

// [instrucción, comprobación sobre los archivos finales (true = el cambio quedó bien), opts?]
// opts: { fixture, setup(siteDir) sobre la copia, images (rutas), expect: "reject" si lo correcto es no aplicar, ambiguous }
const CASES = [
  ["Cambia el título principal de la portada por \"Diseño web en Monterrey\"",
    f => /<h1>\s*Diseño web en Monterrey\s*<\/h1>/.test(f["index.html"])],
  ["En la portada cambia el texto \"Soluciones para tu negocio.\" por \"Creamos sitios rápidos y modernos.\"",
    f => has(f["index.html"], "Creamos sitios rápidos y modernos.") && !f["index.html"].includes("Soluciones para tu negocio.")],
  ["En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos",
    f => has(f["contacto.html"], "10 a 19", ">Hablemos<") && !f["contacto.html"].includes("9 a 18")],
  ["Cambia el teléfono 555-1234 por 555-9876 en todas las páginas",
    phoneCheck],
  ["Cambia el color de fondo del encabezado a verde oscuro #1b5e20",
    f => /header\s*\{[^}]*background[^;]*#1b5e20/i.test(f["css/styles.css"])],
  ["Cambia el texto del menú Blog por Noticias en todas las páginas",
    f => PAGES.every(p => />\s*Noticias\s*<\/a>/.test(f[p]) && !/>\s*Blog\s*<\/a>/.test(f[p]))],
  ["En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"",
    servicesCheck],
  ["En el artículo del blog cambia el título Primer artículo por Lanzamos nuestra nueva web",
    f => /<h1>\s*Lanzamos nuestra nueva web\s*<\/h1>/.test(f["blog/post.html"])],
  ["Cambia el título de la pestaña de la página de servicios a \"Servicios | Mi Empresa Monterrey\"",
    f => has(f["servicios.html"], "<title>Servicios | Mi Empresa Monterrey</title>")],
  // Choca con la regla de solo editar (agrega contenido): se reporta como "ambiguo", no como acierto o fallo.
  ["En la página de contacto agrega el correo hola@miempresa.com debajo del horario",
    f => has(f["contacto.html"], "hola@miempresa.com"), { ambiguous: true }],
  // 11. El span no se puede quitar (solo editar): lo correcto es conservarlo.
  ["Cambia el título principal de la portada por \"Bienvenidos a Panadería Sol\"",
    f => /<h1>Bienvenidos a <span>\s*Panadería Sol\s*<\/span><\/h1>/.test(f["index.html"]),
    { setup: dir => edit(dir, "index.html", t => t.replace("<h1>Bienvenidos a Mi Empresa</h1>", "<h1>Bienvenidos a <span>Mi Empresa</span></h1>")) }],
  ["Reemplaza la foto del equipo por la imagen adjunta",
    f => { const m = /<img[^>]*src="(assets\/uploads\/[0-9a-f]{16}\.png)"/.exec(f["index.html"]); return !!m && m[1] in f; },
    { fixture: FIXTURE_SIMPLE, images: [path.join(FIXTURE_SIMPLE, "img", "equipo.png")] }],
  ["Aumenta el margen del contenido principal (main) a 40px",
    f => /main\s*\{[^}]*margin\s*:\s*40px/.test(f["css/styles.css"]),
    { setup: dir => edit(dir, "css/styles.css", t => t + "main { margin: 20px; }\n") }],
  ["Agrega una sección nueva de testimonios en la portada",
    (f, snapshot) => JSON.stringify(f) === JSON.stringify(snapshot), { expect: "reject" }],
  // 15. Página de 30-50 KB (cerca de MAX_FILE_CHARS) con la misma instrucción del caso 7.
  ["En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"",
    f => servicesCheck(f) && f["servicios.html"].split("Párrafo de relleno número").length - 1 === 1000,
    { setup: dir => {
      edit(dir, "servicios.html", t => t.replace("</main>", Array.from({ length: 1000 }, (_, i) => `        <p>Párrafo de relleno número ${i}.</p>`).join("\n") + "\n    </main>"));
      const size = fs.statSync(path.join(dir, "servicios.html")).size;
      if (!(size > 30000 && size < 50000)) throw new Error(`servicios.html pesa ${size} B, fuera de 30-50 KB`);
    } }],
  ["Cambia el teléfono 555-1234 por 555-9876 en todas las páginas",
    f => phoneCheck(f) && Object.entries(f).filter(([file]) => /\.(html|css)$/.test(file)).every(([, text]) => !/(^|[^\r])\n/.test(text)),
    { setup: dir => Object.keys(readAll(dir)).filter(file => /\.(html|css)$/.test(file))
      .forEach(file => edit(dir, file, t => t.replace(/\r?\n/g, "\r\n"))) }]
];
// 17 fuera del bloque CASES: testTicket.js cuenta sus 16 literales. "en <página>" sin "página de".
CASES.push(["Cambia el título de la portada a \"Diseño web en Monterrey\" y en contacto pon el horario 10 a 19",
  f => /<h1>\s*Diseño web en Monterrey\s*<\/h1>/.test(f["index.html"]) && has(f["contacto.html"], "10 a 19") && !f["contacto.html"].includes("9 a 18")]);
// 18. Pedido mixto: la parte imposible se separa antes del modelo (como en POST /api/change) y se avisa en limitations.
CASES.push(["Cambia el teléfono a 555-4321 y agrega una sección de testimonios",
  (f, snapshot, summary) => PAGES.every(p => has(f[p], "555-4321")) && !Object.values(f).some(text => /testimonio/i.test(text))
    && (summary.limitations || []).some(text => /secci[oó]n/i.test(text))]);

function readAll(dir, prefix = "") {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, readAll(path.join(dir, entry.name), rel));
    else files[rel] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  return files;
}

// ---------- Proceso hijo: un caso ----------
if (process.argv[2] === "--child") {
  const index = Number(process.argv[3]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bench-gemma-"));
  const siteDir = path.join(root, "sitio");
  const [instruction, check, opts = {}] = CASES[index];
  fs.cpSync(opts.fixture || FIXTURE, siteDir, { recursive: true });
  opts.setup?.(siteDir);
  const snapshot = readAll(siteDir);
  Object.assign(process.env, {
    AGENT_SITE_DIR: siteDir, AGENT_DIRECT_MODE: "1", AGENT_PORT: "0",
    AGENT_BACKUP_DIR: path.join(root, "backups"), AGENT_SCREENSHOT_DIR: path.join(root, "shots")
  });

  // Cada llamada a Ollama: etapa, segundos y tokens (prompt_eval_count/eval_count que devuelve Ollama).
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (!String(url).includes("/api/")) return realFetch(url, options);
    const body = JSON.parse(options.body);
    // En todos los mensajes y la reparación primero: una reparación que continúe el chat del plan sigue siendo reparación.
    const text = body.messages.map(message => message.content).join("\n");
    const stage = [["Corrige una propuesta", "reparación"], ["agente de mantenimiento", "plan"], ["revisor independiente", "revisión"],
      ["verificador independiente", "verificación"], ["verificador de solicitudes", "ya-cumplido"]].find(([key]) => text.includes(key))?.[1] || "otra";
    // Nonce por caso y corrida: llama.cpp reutiliza la caché con prompts idénticos y daría tiempos optimistas.
    const system = body.messages.find(message => message.role === "system");
    if (system) system.content = `[bench ${process.env.BENCH_RUN}-${index}]\n${system.content}`;
    options = { ...options, body: JSON.stringify(body) };
    const start = Date.now();
    try {
      const response = await realFetch(url, options);
      // JSON de una línea o NDJSON (stream): la última línea trae los tiempos y el contenido va repartido en todas.
      response.clone().text().then(text => {
        const lines = text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
        const data = { ...lines.at(-1), message: { content: lines.map(line => line.message?.content || "").join("") } };
        calls.push({ stage, s: (Date.now() - start) / 1000, content: data.message?.content?.slice(0, 600),
          promptTokens: data.prompt_eval_count, outTokens: data.eval_count, genS: data.eval_duration / 1e9, loadS: data.load_duration / 1e9, error: data.error });
      }).catch(error => calls.push({ stage, s: (Date.now() - start) / 1000, error: error.message }));
      return response;
    } catch (error) {
      calls.push({ stage, s: (Date.now() - start) / 1000, error: error.message });
      throw error;
    }
  };

  const { handleChange, parseImage } = require("../agente/server");
  const { splitImpossible } = require("../agente/ticket");
  const images = (opts.images || []).map(file => parseImage({ base64: fs.readFileSync(file).toString("base64"), name: path.basename(file) }));
  const start = Date.now();
  // Como POST /api/change: el modelo recibe solo la parte posible y la otra va al inicio de limitations.
  const split = splitImpossible(instruction);
  handleChange(split?.possible ?? instruction, images).then(result => ({
    status: result.status || (result.applied ? "applied" : "rejected"), applied: !!result.applied, attempts: result.attempts,
    modified: result.modifiedFiles, message: result.message,
    limitations: [...(split?.impossible || []).map(text => `No se hizo: "${text}"`), ...(result.limitations || [])],
    issues: (result.issues || result.verification?.issues || result.review?.issues || []).slice(0, 4)
  }), error => ({ status: "error", applied: false, message: error.message })).then(async summary => {
    await new Promise(resolve => setTimeout(resolve, 200)); // deja terminar los clone().json() pendientes
    const files = readAll(siteDir);
    process.stdout.write("\nBENCH " + JSON.stringify({ index, instruction, ...summary, correct: !!check(files, snapshot, summary), seconds: (Date.now() - start) / 1000, calls }) + "\n");
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  });
  return;
}

// ---------- Proceso padre ----------
const arg = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const parallel = Number(arg("--parallel")) || 1;
const only = arg("--only")?.split(",").map(n => Number(n) - 1) || CASES.map((_, i) => i);

// Muestra de RAM de Ollama, CPU total y carga cada 2 s.
const samples = [];
let lastCpu = os.cpus().map(c => c.times);
const sampler = setInterval(() => {
  let rss = 0;
  try { rss = execFileSync("ps", ["-C", "llama-server", "-o", "rss="], { encoding: "utf8" }).split("\n").reduce((s, l) => s + (Number(l) || 0), 0) / 1024 / 1024; } catch {}
  const now = os.cpus().map(c => c.times);
  const busy = now.reduce((acc, t, i) => { const p = lastCpu[i]; const total = Object.keys(t).reduce((s, k) => s + t[k] - p[k], 0); return acc + (total ? 1 - (t.idle - p.idle) / total : 0); }, 0) / now.length;
  lastCpu = now;
  samples.push({ ollamaGB: rss, cpu: busy, freeGB: os.freemem() / 1024 ** 3 });
}, 2000);

// a la primera / tras reparación / ya cumplido / rechazado / incorrecto / error; el caso ambiguo se etiqueta aparte.
function classify(r, opts) {
  if (opts.ambiguous) return "ambiguo";
  if (r.status === "error" || r.status === "crash") return "error";
  if (r.status === "already_satisfied") return "ya cumplido";
  if (opts.expect === "reject") return !r.applied && r.correct ? "rechazado (esperado)" : r.applied ? "incorrecto" : "rechazado";
  if (r.applied && r.correct) return r.attempts === 1 && !r.calls.some(c => c.stage === "reparación") ? "a la primera" : "tras reparación";
  return r.applied ? "incorrecto" : "rechazado";
}
const HITS = ["a la primera", "tras reparación", "rechazado (esperado)"];
// Los mensajes del servidor pasan de 60 caracteres y son genéricos: el primer issue dice la causa concreta.
const shortReason = r => String(r.issues?.[0] || r.message || r.outcome).replace(/\s+/g, " ").slice(0, 60);

const results = [];
const queue = [...only];
const started = Date.now();
async function worker() {
  while (queue.length) {
    const index = queue.shift();
    console.log(`▶ ${index + 1}. ${CASES[index][0]}`);
    const out = await new Promise(resolve => {
      let text = "";
      const child = spawn(process.execPath, [__filename, "--child", String(index)],
        { cwd: path.join(__dirname, ".."), env: { ...process.env, BENCH_RUN: String(started) } });
      child.stdout.on("data", d => { text += d; });
      child.stderr.on("data", d => { text += d; });
      child.on("close", () => resolve(text));
    });
    const line = out.split("\n").find(l => l.startsWith("BENCH "));
    let parsed;
    try { parsed = line && JSON.parse(line.slice(6)); } catch {}
    const result = parsed || { index, instruction: CASES[index][0], status: "crash", correct: false, message: out.slice(-500), calls: [] };
    result.outcome = classify(result, CASES[index][2] || {});
    results.push(result);
    console.log(`  ${HITS.includes(result.outcome) ? "✓" : "✗"} ${index + 1}. ${result.outcome} (${result.status}) en ${result.seconds?.toFixed(0) ?? "-"} s, intentos ${result.attempts ?? "-"}, llamadas ${result.calls.length}` +
      (result.correct ? "" : ` — ${result.message || ""} ${JSON.stringify(result.issues || [])}`.slice(0, 400)));
    // Lo que objetó el revisor y lo que propuso la reparación: para saber si un "tras reparación" fue un rechazo falso.
    result.calls.filter(call => ["revisión", "reparación"].includes(call.stage) && call.content)
      .forEach(call => console.log(`    [${call.stage}] ${call.content.replace(/\s+/g, " ")}`));
  }
}

Promise.all(Array.from({ length: parallel }, worker)).then(() => {
  clearInterval(sampler);
  const wall = (Date.now() - started) / 1000;
  results.sort((a, b) => a.index - b.index);
  const allCalls = results.flatMap(r => r.calls.filter(c => c.outTokens));
  const sum = key => allCalls.reduce((s, c) => s + (c[key] || 0), 0);
  const max = key => Math.max(0, ...samples.map(s => s[key]));
  const scored = results.filter(r => r.outcome !== "ambiguo");
  const failures = Object.entries(scored.filter(r => !HITS.includes(r.outcome)).reduce((acc, r) => {
    const key = shortReason(r);
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {})).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const report = {
    parallel, cases: results.length, correct: scored.filter(r => HITS.includes(r.outcome)).length, scored: scored.length,
    hitRate: scored.length ? +(scored.filter(r => HITS.includes(r.outcome)).length / scored.length * 100).toFixed(0) : 0,
    outcomes: results.reduce((acc, r) => ({ ...acc, [r.outcome]: (acc[r.outcome] || 0) + 1 }), {}),
    topFailures: failures,
    wallMin: +(wall / 60).toFixed(1), perChangeAvgS: +(results.reduce((s, r) => s + (r.seconds || 0), 0) / results.length).toFixed(0),
    changesPerHour: +(results.length / wall * 3600).toFixed(1),
    llmCalls: allCalls.length, avgPromptTokens: allCalls.length ? Math.round(sum("promptTokens") / allCalls.length) : null,
    avgOutTokens: allCalls.length ? Math.round(sum("outTokens") / allCalls.length) : null,
    genTokPerS: sum("genS") ? +(sum("outTokens") / sum("genS")).toFixed(1) : null,
    peakOllamaGB: +max("ollamaGB").toFixed(1), peakCpu: +(max("cpu") * 100).toFixed(0), minFreeGB: +Math.min(...samples.map(s => s.freeGB)).toFixed(1),
    byStage: Object.fromEntries([...new Set(allCalls.map(c => c.stage))].map(stage => {
      const list = allCalls.filter(c => c.stage === stage);
      return [stage, { n: list.length, avgS: +(list.reduce((s, c) => s + c.s, 0) / list.length).toFixed(0) }];
    }))
  };
  const file = path.join(os.tmpdir(), `bench-gemma-p${parallel}-${started}.json`);
  fs.writeFileSync(file, JSON.stringify({ report, results }, null, 2));
  const cell = (text, width) => String(text).slice(0, width).padEnd(width);
  console.log("\n" + ["caso", "resultado", "intentos", "llamadas", "segundos", "motivo"].map((h, i) => cell(h, [4, 20, 8, 8, 8, 0][i] || 60)).join(" | "));
  for (const r of results) {
    console.log([cell(r.index + 1, 4), cell(r.outcome, 20), cell(r.attempts ?? "-", 8), cell(r.calls.length, 8), cell(r.seconds?.toFixed(0) ?? "-", 8),
      HITS.includes(r.outcome) ? "" : shortReason(r)].join(" | "));
  }
  console.log(`\nAciertos: ${report.correct}/${report.scored} (${report.hitRate}%, sin el caso ambiguo; incluye rechazos esperados) · ${report.genTokPerS ?? "-"} tok/s`);
  console.log("Fallos más frecuentes:", failures.length ? "" : "ninguno");
  failures.forEach(([text, n]) => console.log(`  ${n}× ${text}`));
  console.log("\nRESUMEN", JSON.stringify(report, null, 2), "\nDetalle:", file);
});
