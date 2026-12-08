// Ollama en stream (NDJSON): contenido por trozos, reintentos, error dentro del stream y los dos topes (total e inactividad).
const assert = require("node:assert/strict");
const http = require("node:http");

const LIMIT = 3000; // inactividad = LIMIT / 3 = 1000 ms
const line = data => JSON.stringify(data) + "\n";
const piece = text => line({ message: { role: "assistant", content: text }, done: false });
const done = (reason = "stop") => line({ message: { role: "assistant", content: "" }, done: true, done_reason: reason, prompt_eval_count: 42, eval_count: 7 });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Cada petición toma el siguiente guion: lista de [espera en ms, texto a escribir].
const scripts = [];
let requests = 0;
const mock = http.createServer((req, res) => {
  req.resume();
  req.on("end", async () => {
    requests++;
    const script = scripts.shift() || [];
    res.on("error", () => {});
    let headed = false;
    // Un guion que empieza con "headers" manda las cabeceras ya, antes del primer trozo.
    if (script[0] === "headers") {
      script.shift();
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.flushHeaders();
      headed = true;
    }
    for (const [delay, text] of script) {
      await wait(delay);
      if (res.destroyed) return;
      if (!headed) { res.writeHead(200, { "Content-Type": "application/x-ndjson" }); headed = true; }
      res.write(text);
    }
    if (!headed) res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    res.end();
  });
});

(async () => {
  await new Promise(resolve => mock.listen(0, "127.0.0.1", resolve));
  process.env.OLLAMA_URL = `http://127.0.0.1:${mock.address().port}/api/chat`;
  process.env.OLLAMA_TIMEOUT_MS = String(LIMIT);
  const { chatOllama } = require("../agente/changeVerifier");
  const run = async (...attempts) => { requests = 0; scripts.length = 0; scripts.push(...attempts); return chatOllama([]); };

  try {
    // a) Tres trozos de contenido y la línea final: contenido concatenado.
    assert.equal(await run([[0, piece("{\"ok\"")], [10, piece(":")], [10, piece("true}")], [10, done()]]), "{\"ok\":true}");
    assert.equal(requests, 1);
    console.log("✓ (a) trozos concatenados");

    // b) Una línea JSON partida en dos write.
    const whole = piece("{\"b\":1}");
    assert.equal(await run([[0, whole.slice(0, 15)], [20, whole.slice(15) + done()]]), "{\"b\":1}");
    console.log("✓ (b) línea partida en dos trozos");

    // c) "length" en el primer intento, "stop" en el segundo.
    assert.equal(await run([[0, piece("{\"cort")], [0, done("length")]], [[0, piece("{\"c\":2}")], [0, done()]]), "{\"c\":2}");
    assert.equal(requests, 2);
    console.log("✓ (c) length → reintento");

    // d) Línea de error por repetición a mitad del stream: reintenta y devuelve el segundo.
    assert.equal(await run([[0, piece("{\"a\":\"aaaa")], [0, line({ error: "prediction aborted, token repeat limit reached" })]],
      [[0, piece("{\"d\":4}")], [0, done()]]), "{\"d\":4}");
    assert.equal(requests, 2);
    // Dos repeticiones dentro del stream: el mismo "no se pudo" por bucle que el 500.
    await assert.rejects(run([[0, line({ error: "token repeat limit reached" })]], [[0, line({ error: "token repeat limit reached" })]]),
      error => error.code === "MODEL_LOOP" && error.repeated === true);
    // Otra línea de error: falla, sin reintento.
    await assert.rejects(run([[0, line({ error: "model runner crashed" })]]), /Ollama respondió error: model runner crashed/);
    assert.equal(requests, 1);
    console.log("✓ (d) error dentro del stream: repeat limit reintenta, otro error falla");

    // e) Cabeceras y primer trozo a los 2000 ms (más que la inactividad de 1000 ms): el prefill no tiene tope de inactividad.
    assert.equal(await run([[2000, piece("{\"e\":5}")], [300, done()]]), "{\"e\":5}");
    // Si Ollama manda las cabeceras antes del prefill, la inactividad tampoco cuenta hasta el primer trozo.
    assert.equal(await run(["headers", [2000, piece("{\"e\":6}")], [300, done()]]), "{\"e\":6}");
    console.log("✓ (e) prefill largo sin tope de inactividad (con cabeceras juntas o antes)");

    // f) Primer trozo inmediato y luego 1500 ms de silencio: AbortError antes del tope total.
    let start = Date.now();
    await assert.rejects(run([[0, piece("{\"f\"")], [1500, done()]], [[0, done()]]), error => error.name === "AbortError");
    assert.ok(Date.now() - start < LIMIT, `cortó a los ${Date.now() - start} ms`);
    assert.equal(requests, 1, "un corte no se reintenta");
    console.log("✓ (f) inactividad tras el primer trozo corta");

    // g) Stream que termina sin done:true: error, nunca contenido parcial.
    await assert.rejects(run([[0, piece("{\"g\":")], [0, piece("7}")]]), /sin done:true/);
    // Sin message.content de texto: mismo error que sin stream; una línea de error vacía sigue siendo error.
    await assert.rejects(run([[0, line({ done: true, done_reason: "stop" })]]), /no contiene message.content/);
    await assert.rejects(run([[0, line({ message: { content: 123 }, done: false })], [0, done()]]), /no contiene message.content/);
    await assert.rejects(run([[0, line({ error: "" })]]), /Ollama respondió error/);
    console.log("✓ (g) stream incompleto, sin message.content o con error vacío: rechazado");

    // Tope total con el stream en marcha: trozos cada 800 ms (< inactividad) hasta pasar los 3000 ms.
    start = Date.now();
    await assert.rejects(run(Array.from({ length: 6 }, () => [800, piece("x")])), error => error.name === "AbortError");
    assert.ok(Date.now() - start < LIMIT + 700, `cortó a los ${Date.now() - start} ms`);
    console.log("✓ el tope total también cubre la lectura del cuerpo");

    // h) El fetch lleva el dispatcher propio: sin él, undici corta a los 300 s esperando cabeceras (no se puede esperar aquí).
    const realFetch = global.fetch;
    let options;
    global.fetch = (url, opts) => { options = opts; return realFetch(url, opts); };
    try {
      assert.equal(await run([[0, piece("{\"h\":8}")], [0, done()]]), "{\"h\":8}");
    } finally {
      global.fetch = realFetch;
    }
    assert.ok(options.dispatcher instanceof require("undici").Agent, "chatOllama debe pasar su Agent de undici");
    console.log("✓ (h) fetch con dispatcher sin el headersTimeout de 300 s");
  } finally {
    mock.closeAllConnections();
    mock.close();
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
