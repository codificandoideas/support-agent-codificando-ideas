// Caso 3 del bench: gemma lleva "el título Contacto por Hablemos" al <title>; stripUnrequestedTitle lo quitaba y el cambio
// terminaba rechazado. Si X es exactamente el <h1> de la página nombrada, el reemplazo va al <h1> y se avisa al cliente.
// Ollama simulado; Playwright real en el flujo completo.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const assert = require("node:assert/strict");

const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "title-h1-test-"));
const siteDir = path.join(tempRoot, "sitio");

let plan = [];
const prompts = { review: [], repair: [] };

function readAll(dir, prefix = "") {
  const files = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(files, readAll(path.join(dir, entry.name), relative));
    else files[relative] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  return files;
}

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const [system, user] = JSON.parse(body).messages.map(message => message.content);
    let payload;
    if (system.includes("Eres un agente de mantenimiento web")) {
      payload = { explanation: "Plan simulado.", changes: plan, completedTasks: [], limitations: [] };
    } else if (system.includes("Eres un revisor independiente")) {
      prompts.review.push(user);
      payload = { approved: true, issues: [], review: "ok" };
    } else if (system.includes("Corrige una propuesta de cambios web")) {
      prompts.repair.push(user);
      payload = { explanation: "Reparación simulada.", changes: plan, completedTasks: [], limitations: [] };
    } else if (system.includes("Eres un verificador independiente")) {
      payload = { approved: true, issues: [], review: "simulado", verifiedTasks: [], unverifiedTasks: [] };
    } else {
      res.writeHead(500);
      return res.end("{}");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: { content: JSON.stringify(payload) } }));
  });
});

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  fs.cpSync(FIXTURE, siteDir, { recursive: true });
  process.env.AGENT_SITE_DIR = siteDir;
  process.env.AGENT_DIRECT_MODE = "1"; // sitio sin git: modo directo explícito
  process.env.AGENT_BACKUP_DIR = path.join(tempRoot, "backups");
  process.env.AGENT_SCREENSHOT_DIR = path.join(tempRoot, "screenshots");
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.AGENT_PORT = "0";
  const { handleChange, validateChanges, stripUnrequestedTitle } = require("../agente/server");

  try {
    const files = readAll(siteDir);
    const CASE3 = "En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos";
    const TITLE = { find: "<title>Contacto | Mi Empresa</title>", replace: "<title>Contacto por Hablemos</title>" };
    const HOURS = { find: "<p>Horario: 9 a 18</p>", replace: "<p>Horario: 10 a 19</p>" };
    const H1 = { find: "<h1>Contacto</h1>", replace: "<h1>Hablemos</h1>" };
    const TAB_ERROR = /Se cambió el título de la pestaña \(<title>\) y no se pidió/;
    const NOTE = "Se cambió el título visible (<h1>) de contacto.html; la pestaña (<title>) se dejó igual.";
    const strip = (instruction, changes, proposal, site = files) =>
      stripUnrequestedTitle(validateChanges({ changes }, site, instruction), site, instruction, proposal);

    // (a) Edits de gemma: <title> + horario.
    let proposal = { limitations: [] };
    let [contact] = strip(CASE3, [{ file: "contacto.html", edits: [TITLE, HOURS] }], proposal);
    assert.equal(contact.content, files["contacto.html"].replace(HOURS.find, HOURS.replace).replace(H1.find, H1.replace));
    assert.deepEqual(contact.edits, [HOURS, H1]);
    assert.deepEqual(proposal.limitations, [NOTE]);
    console.log("✓ (a) <title> + horario: queda el horario y el <h1>, con aviso al cliente");

    // (b) Solo el <title>: ya no es el error de pestaña.
    [contact] = strip(CASE3, [{ file: "contacto.html", edits: [TITLE] }], {});
    assert.deepEqual(contact.edits, [H1]);
    assert.match(contact.content, /<title>Contacto \| Mi Empresa<\/title>/);
    console.log("✓ (b) solo <title>: queda solo el <h1>");

    // (c) X que no es el <h1>.
    const other = "En la página de contacto cambia el horario a 10 a 19 y el título Bienvenida por Hola";
    proposal = {};
    [contact] = strip(other, [{ file: "contacto.html", edits: [TITLE, HOURS] }], proposal);
    assert.deepEqual(contact.edits, [HOURS]);
    assert.equal(proposal.limitations, undefined);
    assert.throws(() => strip(other, [{ file: "contacto.html", edits: [TITLE] }]), TAB_ERROR);
    console.log("✓ (c) X distinto del <h1>: no se añade nada");

    // (d) <h1> con etiqueta interna.
    const span = { ...files, "index.html": files["index.html"].replace("<h1>Bienvenidos a Mi Empresa</h1>", "<h1>Bienvenidos a <span>Mi Empresa</span></h1>") };
    assert.throws(() => strip("En la portada cambia el título Bienvenidos a Mi Empresa por Hola",
      [{ file: "index.html", edits: [{ find: "<title>Inicio | Mi Empresa</title>", replace: "<title>Hola</title>" }] }], {}, span), TAB_ERROR);
    console.log("✓ (d) <h1> con <span>: no se añade nada");

    // (e) Un edit que ya cambia el <h1>.
    [contact] = strip(CASE3, [{ file: "contacto.html", edits: [TITLE, { find: H1.find, replace: "<h1>Hablemos ya</h1>" }] }], {});
    assert.deepEqual(contact.edits, [{ find: H1.find, replace: "<h1>Hablemos ya</h1>" }]);
    console.log("✓ (e) el <h1> ya editado no se duplica");

    // (f) La solicitud nombra la pestaña.
    [contact] = strip("cambia el título de la pestaña Contacto por Hablemos", [{ file: "contacto.html", edits: [TITLE] }], {});
    assert.deepEqual(contact.edits, [TITLE]);
    console.log("✓ (f) con 'pestaña' se conserva el <title> y no se toca el <h1>");

    // (g) Archivo fuera de las páginas nombradas.
    const services = "En la página de servicios cambia el título Contacto por Hablemos";
    assert.throws(() => strip(services, [{ file: "contacto.html", edits: [TITLE] }]), TAB_ERROR);
    console.log("✓ (g) página no nombrada: no se añade");

    // Encontrados en revisión: dónde termina Y no se sabe por la frase; solo vale si gemma puso Y (o "X por Y") en el <title>.
    const tab = text => ({ find: TITLE.find, replace: `<title>${text}</title>` });
    [contact] = strip("En la página de contacto, ¿puedes cambiar el título Contacto por Hablemos?", [{ file: "contacto.html", edits: [tab("Hablemos"), HOURS] }], {});
    assert.deepEqual(contact.edits, [HOURS, H1]);
    for (const [instruction, text] of [
      ["En contacto cambia el color del título Contacto por rojo", "Hablemos"],
      ["En la página de contacto cambia el título Contacto por Pan y Café", "Pan y Café"],
      ["En la página de contacto cambia el título Contacto por Hablemos para que suene más cercano", "Hablemos"],
      ["En la página de contacto cambia el subtítulo Contacto por Hablemos", "Hablemos"],
      ["En la página de contacto no cambies el título Contacto por Hablemos, solo el horario a 10 a 19", "Hablemos"]
    ]) {
      proposal = {};
      [contact] = strip(instruction, [{ file: "contacto.html", edits: [tab(text), HOURS] }], proposal);
      assert.deepEqual(contact.edits, [HOURS], instruction);
      assert.equal(proposal.limitations, undefined, instruction);
    }
    console.log("✓ Y confirmado por el <title> de gemma; color del título, Y cortado, subtítulo y negación no añaden nada");

    // (h) Flujo completo con el plan de gemma.
    plan = [{ file: "contacto.html", edits: [TITLE, HOURS] }];
    const result = await handleChange(CASE3);
    assert.equal(result.applied, true, JSON.stringify(result));
    assert.equal(result.attempts, 1);
    assert.equal(prompts.repair.length, 0);
    const html = fs.readFileSync(path.join(siteDir, "contacto.html"), "utf8");
    assert.ok(html.includes("<h1>Hablemos</h1>") && html.includes("<p>Horario: 10 a 19</p>") && html.includes("<title>Contacto | Mi Empresa</title>"), html);
    const proposed = prompts.review.at(-1).split("DESPUÉS PROPUESTO")[1];
    assert.ok(proposed.includes("<h1>Hablemos</h1>") && !proposed.includes("<title>"), proposed);
    assert.ok(result.limitations.includes(NOTE), JSON.stringify(result.limitations));
    console.log("✓ (h) flujo completo: a la primera, sin reparación; el revisor ve el <h1> y no el <title>");

    console.log("\nRESULTADO: PRUEBA SUPERADA.");
  } catch (error) {
    console.error("PRUEBA FALLIDA:", error);
    process.exitCode = 1;
  } finally {
    mock.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
})();
