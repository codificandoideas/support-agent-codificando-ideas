// POST /api/change responde 202 { id, statusUrl } y el flujo sigue en segundo plano: esto consulta el estado hasta
// que termina y devuelve { status, body } como lo devolvía antes el POST (status = httpStatus del resultado).
async function waitChange(base, id, headers = {}, { interval = 50, timeout = 120000 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const response = await fetch(`${base}/api/change/${id}`, { headers });
    const entry = await response.json();
    if (!response.ok) throw new Error(`GET /api/change/${id} respondió ${response.status}: ${JSON.stringify(entry)}`);
    if (entry.status !== "running") return { status: entry.result.httpStatus, body: entry.result, entry };
    if (Date.now() > deadline) throw new Error(`El cambio ${id} sigue en curso tras ${timeout} ms.`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

// base: "http://127.0.0.1:<puerto>". Un error inmediato (400, 409, 413...) se devuelve tal cual, sin consultar.
async function postChange(base, body, headers = {}) {
  const response = await fetch(`${base}/api/change`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
  const data = await response.json();
  if (response.status !== 202) return { status: response.status, body: data };
  return waitChange(base, data.id, headers);
}

// Copia a propósito: si el servidor cambia el derivado, los enlaces ya enviados dejan de abrir y la prueba lo dice.
const previewIdOf = id => require("node:crypto").createHash("sha256").update(id).digest("hex").slice(0, 32);

module.exports = { postChange, waitChange, previewIdOf };
