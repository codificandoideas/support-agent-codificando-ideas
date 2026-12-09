// Una subpágina sin snapshot en la inspección ANTES se reintenta una vez (con index.html primero, porque inspectSite
// lanza si falla la primera) y, si vuelve a fallar, el cambio sigue en vez de abortar.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "before-retry-"));
const siteDir = path.join(root, "site");
fs.mkdirSync(siteDir);
fs.writeFileSync(path.join(siteDir, "index.html"), "<!DOCTYPE html><html><head><title>A</title></head><body><h1>Hola</h1></body></html>");
fs.writeFileSync(path.join(siteDir, "menu.html"), "<!DOCTYPE html><html><head><title>M</title></head><body><p>Tacos $85</p></body></html>");
Object.assign(process.env, { AGENT_SITE_DIR: siteDir, AGENT_DIRECT_MODE: "1", AGENT_BACKUP_DIR: path.join(root, "b"), AGENT_SCREENSHOT_DIR: path.join(root, "s"),
  AGENT_PORT: "0", OLLAMA_URL: "http://127.0.0.1:1/mock", OLLAMA_MODEL: "m" });

const browserPath = require.resolve("../agente/browser.js");
const snap = title => ({ title, bodyText: title, headings: [], sections: [], images: [], pageInfo: { heading: title, pageTitle: title } });
const calls = [];
// Mismo contrato que inspectSite: si falla la PRIMERA página lanza; las demás quedan con snapshot:null.
require.cache[browserPath] = { id: browserPath, filename: browserPath, loaded: true, exports: { SITE_ORIGIN: "http://sitio.invalid", inspectSite: async (stage, { pages }) => {
  calls.push([stage, pages]);
  const out = {};
  for (const [i, file] of pages.entries()) {
    if (file === "menu.html") {
      if (i === 0) throw new Error("La página no respondió a tiempo.");
      out[file] = { snapshot: null, browserErrors: ["x"], failedRequests: [], shared: {} };
    } else out[file] = { snapshot: snap(file), browserErrors: [], failedRequests: [], shared: {} };
  }
  const snapshot = out[pages[0]].snapshot;
  return { success: true, stage, snapshot, pageInfo: snapshot.pageInfo, pages: out, browserErrors: [], failedRequests: [] };
} } };
global.fetch = async () => { throw new Error("ollama simulado: sin respuesta"); };

const { handleChange } = require("../agente/server");

handleChange("Cambia el encabezado a Adiós").then(result => {
  const retry = calls.find(([stage]) => stage === "before-retry");
  assert.ok(retry, JSON.stringify(calls));
  assert.deepEqual(retry[1], ["index.html", "menu.html"]);
  assert.doesNotMatch(String(result?.message), /no respondió/);
  console.log("✓ la subpágina sin snapshot se reintenta con index.html primero y el cambio no aborta");
  process.exit(0);
}, error => {
  assert.doesNotMatch(error.message, /no respondió|inspeccionar/, error.message);
  assert.ok(calls.some(([stage]) => stage === "before-retry"), JSON.stringify(calls));
  console.log("✓ la subpágina sin snapshot se reintenta con index.html primero y el cambio no aborta");
  process.exit(0);
}).catch(error => { console.error(error); process.exit(1); });
