// Benchmark con el modelo REAL (no va en runAll): 10 cambios típicos sobre una copia del sitio de 4 páginas.
// Uso: node tests/benchGemma.js [--parallel N] [--only 1,4,7]
// Cada caso corre en su propio proceso y su propia copia del sitio (modo directo); N casos a la vez simulan N clientes.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const PAGES = ["index.html", "servicios.html", "contacto.html", "blog/post.html"];
const has = (text, ...parts) => parts.every(part => text.includes(part));

// [instrucción, comprobación sobre los archivos finales (true = el cambio quedó bien)]
const CASES = [
  ["Cambia el título principal de la portada por \"Diseño web en Monterrey\"",
    f => /<h1>\s*Diseño web en Monterrey\s*<\/h1>/.test(f["index.html"])],
  ["En la portada cambia el texto \"Soluciones para tu negocio.\" por \"Creamos sitios rápidos y modernos.\"",
    f => has(f["index.html"], "Creamos sitios rápidos y modernos.") && !f["index.html"].includes("Soluciones para tu negocio.")],
  ["En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos",
    f => has(f["contacto.html"], "10 a 19", ">Hablemos<") && !f["contacto.html"].includes("9 a 18")],
  ["Cambia el teléfono 555-1234 por 555-9876 en todas las páginas",
    f => PAGES.every(p => has(f[p], "555-9876", "tel:5559876") && !f[p].includes("1234"))],
  ["Cambia el color de fondo del encabezado a verde oscuro #1b5e20",
    f => /header\s*\{[^}]*background[^;]*#1b5e20/i.test(f["css/styles.css"])],
  ["Cambia el texto del menú Blog por Noticias en todas las páginas",
    f => PAGES.every(p => />\s*Noticias\s*<\/a>/.test(f[p]) && !/>\s*Blog\s*<\/a>/.test(f[p]))],
  ["En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"",
    f => has(f["servicios.html"], "Diseño web, tiendas en línea y soporte.")],
  ["En el artículo del blog cambia el título Primer artículo por Lanzamos nuestra nueva web",
    f => /<h1>\s*Lanzamos nuestra nueva web\s*<\/h1>/.test(f["blog/post.html"])],
  ["Cambia el título de la pestaña de la página de servicios a \"Servicios | Mi Empresa Monterrey\"",
    f => has(f["servicios.html"], "<title>Servicios | Mi Empresa Monterrey</title>")],
  ["En la página de contacto agrega el correo hola@miempresa.com debajo del horario",
    f => has(f["contacto.html"], "hola@miempresa.com")]
];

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
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  Object.assign(process.env, {
    AGENT_SITE_DIR: siteDir, AGENT_DIRECT_MODE: "1", AGENT_PORT: "0",
    AGENT_BACKUP_DIR: path.join(root, "backups"), AGENT_SCREENSHOT_DIR: path.join(root, "shots")
  });

  // Cada llamada a Ollama: etapa, segundos y tokens (prompt_eval_count/eval_count que devuelve Ollama).
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (!String(url).includes("/api/")) return realFetch(url, options);
    const system = JSON.parse(options.body).messages[0].content;
    const stage = [["agente de mantenimiento", "plan"], ["revisor independiente", "revisión"], ["Corrige una propuesta", "reparación"],
      ["verificador independiente", "verificación"], ["verificador de solicitudes", "ya-cumplido"]].find(([key]) => system.includes(key))?.[1] || "otra";
    const start = Date.now();
    try {
      const response = await realFetch(url, options);
      response.clone().json().then(data => calls.push({ stage, s: (Date.now() - start) / 1000,
        promptTokens: data.prompt_eval_count, outTokens: data.eval_count, genS: data.eval_duration / 1e9, loadS: data.load_duration / 1e9 })).catch(() => {});
      return response;
    } catch (error) {
      calls.push({ stage, s: (Date.now() - start) / 1000, error: error.message });
      throw error;
    }
  };

  const { handleChange } = require("../agente/server");
  const [instruction, check] = CASES[index];
  const start = Date.now();
  handleChange(instruction).then(result => ({
    status: result.status || (result.applied ? "applied" : "rejected"), applied: !!result.applied, attempts: result.attempts,
    modified: result.modifiedFiles, message: result.message,
    issues: (result.verification?.issues || result.review?.issues || []).slice(0, 4)
  }), error => ({ status: "error", applied: false, message: error.message })).then(async summary => {
    await new Promise(resolve => setTimeout(resolve, 200)); // deja terminar los clone().json() pendientes
    const files = readAll(siteDir);
    process.stdout.write("\nBENCH " + JSON.stringify({ index, instruction, ...summary, correct: !!check(files), seconds: (Date.now() - start) / 1000, calls }) + "\n");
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

const results = [];
const queue = [...only];
const started = Date.now();
async function worker() {
  while (queue.length) {
    const index = queue.shift();
    console.log(`▶ ${index + 1}. ${CASES[index][0]}`);
    const out = await new Promise(resolve => {
      let text = "";
      const child = spawn(process.execPath, [__filename, "--child", String(index)], { cwd: path.join(__dirname, "..") });
      child.stdout.on("data", d => { text += d; });
      child.stderr.on("data", d => { text += d; });
      child.on("close", () => resolve(text));
    });
    const line = out.split("\n").find(l => l.startsWith("BENCH "));
    const result = line ? JSON.parse(line.slice(6)) : { index, instruction: CASES[index][0], status: "crash", correct: false, message: out.slice(-500), calls: [] };
    results.push(result);
    console.log(`  ${result.correct ? "✓" : "✗"} ${index + 1}. ${result.status} en ${result.seconds?.toFixed(0)} s, intentos ${result.attempts ?? "-"}, llamadas ${result.calls.length}` +
      (result.correct ? "" : ` — ${result.message || ""} ${JSON.stringify(result.issues || [])}`.slice(0, 400)));
  }
}

Promise.all(Array.from({ length: parallel }, worker)).then(() => {
  clearInterval(sampler);
  const wall = (Date.now() - started) / 1000;
  results.sort((a, b) => a.index - b.index);
  const allCalls = results.flatMap(r => r.calls.filter(c => c.outTokens));
  const sum = key => allCalls.reduce((s, c) => s + (c[key] || 0), 0);
  const max = key => Math.max(0, ...samples.map(s => s[key]));
  const report = {
    parallel, cases: results.length, correct: results.filter(r => r.correct).length,
    wallMin: +(wall / 60).toFixed(1), perChangeAvgS: +(results.reduce((s, r) => s + (r.seconds || 0), 0) / results.length).toFixed(0),
    changesPerHour: +(results.length / wall * 3600).toFixed(1),
    llmCalls: allCalls.length, avgPromptTokens: Math.round(sum("promptTokens") / allCalls.length), avgOutTokens: Math.round(sum("outTokens") / allCalls.length),
    genTokPerS: +(sum("outTokens") / sum("genS")).toFixed(1),
    peakOllamaGB: +max("ollamaGB").toFixed(1), peakCpu: +(max("cpu") * 100).toFixed(0), minFreeGB: +Math.min(...samples.map(s => s.freeGB)).toFixed(1),
    byStage: Object.fromEntries([...new Set(allCalls.map(c => c.stage))].map(stage => {
      const list = allCalls.filter(c => c.stage === stage);
      return [stage, { n: list.length, avgS: +(list.reduce((s, c) => s + c.s, 0) / list.length).toFixed(0) }];
    }))
  };
  const file = path.join(os.tmpdir(), `bench-gemma-p${parallel}-${started}.json`);
  fs.writeFileSync(file, JSON.stringify({ report, results }, null, 2));
  console.log("\nRESUMEN", JSON.stringify(report, null, 2), "\nDetalle:", file);
});
