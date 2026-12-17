// Ollama falso para probar el portal sin el modelo: el agente real, respuestas fijas según marcas en el pedido.
//   "Cambia el título a X"   → pending (cambia el <h1>)      ZZYA → already_satisfied
//   ZZIMPOSIBLE → not_satisfied                             ZZROMPE → change.failed (500)
//   ZZLENTO → el plan tarda FAKE_SLOW_MS (90 s) para probar el 409
// Uso: node tests/fakeOllama.js 11435 y el agente con OLLAMA_URL=http://127.0.0.1:11435/api/chat OLLAMA_MODEL=fake
const http = require("node:http");

// Comienzo del system de cada llamada (testFakeOllama comprueba que siguen en el código).
const MARKERS = {
  plan: "Eres un agente de mantenimiento web.",                     // agente/server.js buildEditorPrompt
  repair: "Corrige una propuesta de cambios web",                   // agente/server.js repairChanges
  review: "Eres un revisor independiente de cambios web.",          // agente/server.js reviewChanges
  verify: "Eres un verificador independiente de modificaciones web.", // agente/changeVerifier.js verifyChange
  current: "Eres un verificador de solicitudes de mantenimiento web." // agente/changeVerifier.js verifyCurrentState
};
const SLOW_MS = Number(process.env.FAKE_SLOW_MS) || 90000;
// Imágenes (base64) que trajo cada llamada, como las recibe Ollama en el mensaje del usuario; el último pedido al final.
const received = [];

// Qué llamada es (por el system) y el pedido del cliente. Las marcas se leen solo del pedido: un <h1> que ya dice
// "ZZLENTO" no debe frenar los pedidos siguientes.
// shortcut: el pedido termina en la primera línea en blanco; leer hasta la siguiente sección si un pedido trae párrafos.
function parse(messages) {
  const kind = Object.keys(MARKERS).find(key => String(messages[0]?.content).startsWith(MARKERS[key]));
  const request = /SOLICITUD(?: DEL USUARIO| ORIGINAL)?:\n([\s\S]*?)\n\n/.exec(messages[1]?.content || "")?.[1] || "";
  return { kind, request, mark: (request.match(/ZZ(?:YA|IMPOSIBLE|ROMPE|LENTO)/) || [])[0] };
}

function answer(messages) {
  const { kind, request, mark } = parse(messages);
  if (kind === "plan" || kind === "repair") {
    const title = /cambia el t[ií]tulo a ([^\n".]+)/i.exec(request)?.[1]?.trim();
    // El primer <h1> sin atributos del sitio (el de tests/fixtures/sitio).
    const h1 = /<h1>[^<]*<\/h1>/.exec(messages[1].content)?.[0];
    const changes = title && h1 && !["ZZYA", "ZZIMPOSIBLE"].includes(mark)
      ? [{ file: "index.html", edits: [{ find: h1, replace: `<h1>${title}</h1>` }] }] : [];
    return { explanation: "Cambio simulado.", changes, completedTasks: changes.length ? ["título"] : [], limitations: [] };
  }
  // Sin cambios propuestos, solo ZZYA está "ya cumplido"; cualquier otro pedido sin cambios es not_satisfied.
  const approved = kind === "current" ? mark === "ZZYA" : true;
  return { approved, issues: approved ? [] : ["Simulado: no se cumple."], review: "Revisión simulada.", verifiedTasks: [], unverifiedTasks: [] };
}

const server = http.createServer((req, res) => {
  const send = (status, data) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); };
  let raw = "";
  req.on("data", chunk => raw += chunk);
  req.on("end", async () => {
    if (req.url === "/api/tags") return send(200, { models: [{ name: "fake:latest" }] });
    let messages;
    try { ({ messages } = JSON.parse(raw)); } catch { return send(400, { error: "JSON inválido" }); }
    if (!Array.isArray(messages)) return send(400, { error: "faltan messages" });
    // Solo en el plan: falla antes del respaldo y el lento ocupa el candado una sola vez.
    const { kind, mark } = parse(messages);
    // Solo la última llamada: agente-falso.sh corre horas y cada imagen pesa hasta ~2.7 MB en base64.
    received.length = 0;
    received.push({ kind, images: messages.flatMap(message => Array.isArray(message?.images) ? message.images : []) });
    if (received.at(-1).images.length) console.log(`Ollama falso: ${kind} con ${received.at(-1).images.length} imagen(es)`);
    if (kind === "plan" && mark === "ZZROMPE") return send(500, { error: "fallo simulado" });
    if (kind === "plan" && mark === "ZZLENTO") await new Promise(resolve => setTimeout(resolve, SLOW_MS));
    // Sin stream (JSON de una pieza): chatOllama lo acepta igual que el NDJSON de Ollama.
    send(200, { message: { role: "assistant", content: JSON.stringify(answer(messages)) }, done: true, done_reason: "stop" });
  });
});

if (require.main === module) server.listen(Number(process.argv[2] || 11435), "127.0.0.1", () => console.log(`Ollama falso en http://127.0.0.1:${server.address().port}/api/chat`));
module.exports = { server, MARKERS, received };
