// Cada intento a Ollama tiene su propio límite: un primer intento lento que termina en "length" no le quita tiempo al reintento.
const assert = require("node:assert/strict");
const http = require("node:http");

const LIMIT = 3000;
const delays = [];

const mock = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const delay = delays.shift();
    const second = delays.length === 0;
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(second
        ? { done_reason: "stop", message: { content: "{\"ok\":true}" } }
        : { done_reason: "length", message: { content: "{\"cort" } }));
    }, delay).unref();
  });
});

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.OLLAMA_TIMEOUT_MS = String(LIMIT);
  const { chatOllama } = require("../agente/changeVerifier");

  try {
    // Juntos (2 × 2000 ms) pasan del límite; cada uno por separado no.
    delays.push(2000, 2000);
    const start = Date.now();
    assert.equal(await chatOllama([]), "{\"ok\":true}");
    assert.ok(Date.now() - start > LIMIT, "los dos intentos juntos deben pasar del límite");
    assert.equal(delays.length, 0, "el reintento se ejecutó");

    // Un intento que sí se pasa del límite sigue abortando.
    delays.push(LIMIT + 1000, 0);
    await assert.rejects(chatOllama([]), error => error.name === "AbortError");
    console.log("OK: cada intento a Ollama tiene su propio límite de tiempo.");
  } finally {
    mock.closeAllConnections();
    mock.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
