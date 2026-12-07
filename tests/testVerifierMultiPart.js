// Caso 3 del bench con gemma real: "cambia el horario a 10 a 19 y el título Contacto por Hablemos" terminó con
// <title>Contacto por Hablemos</title> y el <h1> sin cambiar, y el verificador lo aprobó. Ese cambio no debe aprobarse.
const assert = require("node:assert/strict");

process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  // Lo que contestó gemma: aprobado, con la lectura literal de la solicitud.
  const content = JSON.stringify({ approved: true, issues: [], review: "Se cambió el título a 'Contacto por Hablemos' y el horario a '10 a 19'.",
    verifiedTasks: ["Cambiar el título a 'Contacto por Hablemos'.", "Cambiar el horario a 10 a 19."], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { verifyChange } = require("../agente/changeVerifier");

const contact = (title, h1, hours) => ({
  success: true,
  snapshot: { title, bodyText: `Inicio Servicios Contacto Blog\n${h1}\n\nHorario: ${hours}\n\nTel: 555-1234`, headings: [{ tag: "h1", text: h1 }], sections: [], images: [] },
  browserErrors: [], failedRequests: []
});
const site = page => ({ ...page, pages: { "contacto.html": page } });
const INSTRUCTION = "En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos";
const before = site(contact("Contacto | Mi Empresa", "Contacto", "9 a 18"));

async function main() {
  const wrong = await verifyChange(INSTRUCTION, before, site(contact("Contacto por Hablemos", "Contacto", "10 a 19")));
  assert.equal(wrong.approved, false, "el título quedó 'Contacto por Hablemos' con 'Contacto' intacto");
  assert.ok(wrong.issues.some(issue => issue.includes("contacto por hablemos")), JSON.stringify(wrong.issues));
  console.log("✓ 'Contacto por Hablemos' literal no se aprueba");

  const right = await verifyChange(INSTRUCTION, before, site(contact("Hablemos | Mi Empresa", "Hablemos", "10 a 19")));
  assert.equal(right.approved, true, JSON.stringify(right.issues));
  console.log("✓ reemplazar Contacto por Hablemos sí se aprueba");

  // La misma lectura literal con otra puntuación o con comillas también se detecta.
  for (const instruction of ["¿Puedes cambiar en contacto el título Contacto por Hablemos?", "En contacto cambia el título \"Contacto\"  por «Hablemos»!"]) {
    const result = await verifyChange(instruction, before, site(contact("Contacto por Hablemos", "Contacto", "9 a 18")));
    assert.equal(result.approved, false, instruction);
  }
  console.log("✓ con ¿?, comillas o dobles espacios tampoco se aprueba");

  // Un texto nuevo que lleva "por" (sin o con comillas) y una frase con "por" que ya estaba no bloquean.
  for (const hours of ["lunes a viernes por la mañana", "Abierto los sábados por la tarde"]) {
    const result = await verifyChange(`Cambia el horario a ${hours}`, before, site(contact("Contacto | Mi Empresa", "Contacto", hours)));
    assert.equal(result.approved, true, `${hours}: ${JSON.stringify(result.issues)}`);
  }
  const quoted = await verifyChange("Cambia el horario por \"Abierto por la tarde\"", before, site(contact("Contacto | Mi Empresa", "Contacto", "Abierto por la tarde")));
  assert.equal(quoted.approved, true, JSON.stringify(quoted.issues));
  const already = site(contact("Contacto | Mi Empresa", "Contacto por Hablemos", "9 a 18"));
  const kept = await verifyChange(INSTRUCTION, already, site(contact("Contacto | Mi Empresa", "Contacto por Hablemos", "10 a 19")));
  assert.equal(kept.approved, true, JSON.stringify(kept.issues));
  console.log("✓ un texto nuevo con \"por\" o una frase que ya estaba no bloquean");
}

main().catch(error => { console.error(error); process.exit(1); });
