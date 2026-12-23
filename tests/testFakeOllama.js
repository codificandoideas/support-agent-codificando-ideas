// El Ollama falso (tests/fakeOllama.js) reconoce las llamadas reales del agente: si alguien cambia un system o
// el formato del pedido, el agente falso del portal dejaría de servir y esta prueba lo dice. Sin chromium ni Ollama.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { server, MARKERS, received } = require("./fakeOllama");

// Cada marcador abre un system del código, y el pedido va tras "SOLICITUD…:\n" como lo lee el falso.
const source = ["server.js", "changeVerifier.js"].map(file => fs.readFileSync(path.join(__dirname, "../agente", file), "utf8")).join("\n");
for (const marker of Object.values(MARKERS)) assert.ok(source.includes("content: `" + marker), `falta el system "${marker}"`);
for (const label of ["SOLICITUD DEL USUARIO:\\n", "SOLICITUD ORIGINAL:\\n", "SOLICITUD:\\n"]) assert.ok(source.includes(label), `falta ${label}`);

server.listen(0, "127.0.0.1", async () => {
  try {
    process.env.OLLAMA_URL = `http://127.0.0.1:${server.address().port}/api/chat`;
    const { chatOllama, verifyCurrentState } = require("../agente/changeVerifier");
    const { buildEditorPrompt } = require("../agente/server");
    const files = { "index.html": fs.readFileSync(path.join(__dirname, "fixtures/sitio/index.html"), "utf8") };
    const plan = async instruction => JSON.parse(await chatOllama(buildEditorPrompt(instruction, files)));

    assert.deepEqual((await plan("Cambia el título a Hola")).changes, [{ file: "index.html",
      edits: [{ find: "<h1>Agente V3.3 funcionando correctamente</h1>", replace: "<h1>Hola</h1>" }] }]);
    assert.deepEqual((await plan("Cambia el título a Hola ZZYA")).changes, []);
    assert.deepEqual((await plan("Cambia el título a Hola ZZIMPOSIBLE")).changes, []);
    await assert.rejects(plan("Cambia el título a Hola ZZROMPE"), /Ollama respondió 500/);
    // Las imágenes van en el mensaje del usuario (base64 sin data:) y el falso las registra.
    const [system, user] = buildEditorPrompt("Cambia el título a Hola", files);
    await chatOllama([system, { ...user, images: ["aG9sYQ=="] }]);
    assert.deepEqual(received.at(-1), { kind: "plan", images: ["aG9sYQ=="] });

    // Sin cambios propuestos solo ZZYA queda "ya cumplido" (already_satisfied); lo demás, not_satisfied.
    const current = { success: true, snapshot: { title: "Welcome", headings: [], bodyText: "" } };
    assert.equal((await verifyCurrentState("Cambia el título a Hola ZZYA", current)).approved, true);
    assert.equal((await verifyCurrentState("Cambia el título a Hola ZZIMPOSIBLE", current)).approved, false);
    console.log("OK: el Ollama falso reconoce plan, verificación del estado actual y las marcas");
  } finally {
    server.close();
  }
});
