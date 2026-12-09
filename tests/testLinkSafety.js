// El modelo no puede cambiar destinos (enlaces, formularios, iframes, JSON-LD) ni inventar teléfonos o precios
// que no estén en la solicitud ni en el contenido del cliente: la vista previa no los muestra.
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueban funciones puras
process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
const originalFetch = global.fetch;
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const content = JSON.stringify({ approved: true, issues: [], review: "ok", verifiedTasks: [], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { editOnlyIssues } = require("../agente/server");
const { verifyChange } = require("../agente/changeVerifier");

const page = body => ({ "index.html": `<!DOCTYPE html><html><head><title>A</title></head><body>${body}</body></html>` });
const check = (site, from, to, allowed) => {
  assert.ok(site["index.html"].includes(from), from);
  return editOnlyIssues(site, [{ file: "index.html", content: site["index.html"].replace(from, to) }], [], allowed);
};
const pass = (...args) => assert.deepEqual(check(...args), [], args.join(" | "));
const fail = (...args) => assert.ok(check(...args).length > 0, args.join(" | "));

// WhatsApp: el número debe venir de la solicitud (tolera el prefijo de país).
const wa = page('<a href="https://wa.me/525500000000">WhatsApp</a><a href="https://pagos.com/pagar">Pagar</a>');
pass(wa, "wa.me/525500000000", "wa.me/525512345678", "Cambia el WhatsApp a 5512345678");
pass(wa, "wa.me/525500000000", "wa.me/525512345678", "Cambia el WhatsApp a 55 1234-5678");
fail(wa, "wa.me/525500000000", "wa.me/525599999999", "Cambia el WhatsApp a 5512345678");
// Sin allowedText (otros llamadores): igual que antes.
pass(wa, "wa.me/525500000000", "wa.me/525599999999");
// ?phone= no es el número que marca wa.me ni tel:.
fail(wa, "wa.me/525500000000", "wa.me/525599999999?phone=5512345678", "Cambia el WhatsApp a 5512345678");
pass(wa, "https://wa.me/525500000000", "https://api.whatsapp.com/send?phone=525512345678", "Cambia el WhatsApp a 5512345678");
pass(wa, "https://wa.me/525500000000", "https://wa.me/message/ABCDEFG", "Mi WhatsApp Business es https://wa.me/message/ABCDEFG");
fail(wa, "https://wa.me/525500000000", "https://wa.me/message/ZZZZZZZ", "Mi WhatsApp Business es https://wa.me/message/ABCDEFG");
console.log("✓ WhatsApp: solo el número pedido");

// "Pagar" a otro dominio: solo si el cliente escribió la URL o el dominio.
const [issue] = check(wa, "https://pagos.com/pagar", "https://evil.example/pagar", "Cambia el texto del botón");
assert.equal(issue, 'index.html: el enlace cambió de "https://pagos.com/pagar" a "https://evil.example/pagar" y ese destino no aparece en la solicitud ni en el contenido del cliente.');
pass(wa, "https://pagos.com/pagar", "https://evil.example/pagar", "El botón Pagar debe ir a https://evil.example/pagar");
pass(wa, "https://pagos.com/pagar", "https://www.cobros.mx/pago/", "El botón Pagar a www.cobros.mx/pago");
fail(wa, "https://pagos.com/pagar", "https://cobros.mx/pago", "El botón Pagar a micobros.mx/pago");
pass(wa, "https://pagos.com/pagar", "contacto.html", "Que Pagar lleve a contacto");
fail(wa, "https://pagos.com/pagar", "mailto:x@evil.example", "Que Pagar sea un correo");
pass(wa, "https://pagos.com/pagar", "mailto:ventas@cliente.mx", "Que Pagar mande correo a ventas@cliente.mx");
fail(wa, "https://pagos.com/pagar", "tel:+525511112222", "Que Pagar llame");
// Una URL concreta no aprueba otra del mismo host; el dominio suelto sí.
fail(wa, "https://pagos.com/pagar", "https://docs.google.com/forms/d/e/OTRO/viewform", "Pon https://docs.google.com/forms/d/e/CLIENTE/viewform");
fail(wa, "https://pagos.com/pagar", "https://paypal.com/donate?hosted_button_id=OTRO123", "Pagar: https://www.paypal.com/donate?hosted_button_id=CLIENTE1");
pass(wa, "https://pagos.com/pagar", "https://paypal.com/donate?hosted_button_id=CLIENTE1", "Pagar: https://www.paypal.com/donate?hosted_button_id=CLIENTE1");
pass(wa, "https://pagos.com/pagar", "https://cobros.mx/x", "Que Pagar lleve a cobros.mx");
fail(wa, "https://pagos.com/pagar", "mailto:tienda@gmail.com", "Mi correo es juan+tienda@gmail.com");
console.log("✓ Enlace Pagar: solo un destino pedido");

// Formularios: el id de Formspree debe estar en la solicitud.
const form = page('<form action="https://formspree.io/f/abc" method="post"><input type="hidden" name="_next" value="gracias.html"><input type="hidden" name="_cc" value="a@cliente.mx"><button>Enviar</button></form>');
fail(form, "https://formspree.io/f/abc", "https://formspree.io/f/xyz", "Cambia el formulario a Formspree");
pass(form, "https://formspree.io/f/abc", "https://formspree.io/f/xyz", "Mi nuevo Formspree es https://formspree.io/f/xyz");
fail(form, "https://formspree.io/f/abc", "https://formsubmit.co/x@evil.example", "Usa FormSubmit");
pass(form, "https://formspree.io/f/abc", "https://formsubmit.co/hola@cliente.mx", "Usa FormSubmit con hola@cliente.mx");
fail(form, 'value="gracias.html"', 'value="https://evil.example/gracias"', "Cambia el mensaje");
pass(form, 'value="gracias.html"', 'value="exito.html"', "Cambia la página de gracias");
fail(form, 'value="a@cliente.mx"', 'value="x@evil.example"', "Cambia la copia");
pass(form, 'value="a@cliente.mx"', 'value="b@cliente.mx"', "Manda copia a b@cliente.mx");
fail(form, "https://formspree.io/f/abc", "//formspree.io/f/xyz", "Cambia el texto");
fail(form, "https://formspree.io/f/abc", "https://formspree.io/f/contacto", "Arregla el formulario de contacto");
console.log("✓ Formularios: id, _next y _cc deben venir del cliente");

// iframe de Google Forms: otro formulario del mismo servicio solo si lo dio el cliente.
const gform = page('<iframe src="https://docs.google.com/forms/d/e/AAA/viewform?embedded=true"></iframe>');
fail(gform, "/AAA/", "/BBB/", "Actualiza el formulario");
pass(gform, "/AAA/", "/BBB/", "Pon este formulario: https://docs.google.com/forms/d/e/BBB/viewform");
pass(gform, "<iframe ", "<iframe  ", "Actualiza el formulario"); // mismo src
console.log("✓ iframe: otro formulario solo si lo dio el cliente");

// JSON-LD: un teléfono o URL nuevos deben salir de la solicitud.
const ld = page('<script type="application/ld+json">{"@type":"LocalBusiness","telephone":"+52 55 0000 0000","sameAs":["https://facebook.com/a"]}</script><p>Hola</p>');
fail(ld, "+52 55 0000 0000", "+52 55 9999 8888", "Cambia el saludo");
pass(ld, "+52 55 0000 0000", "+52 55 1234 5678", "El teléfono ahora es 55 1234 5678");
fail(ld, "https://facebook.com/a", "https://facebook.com/otro", "Cambia el saludo");
fail(ld, '"+52 55 0000 0000"', "529999999999", "Cambia el saludo"); // número sin comillas
pass(ld, "+52 55 0000 0000", "+52 55 1234 5678 ext. 12", "El teléfono es 55 1234 5678 ext. 12");
const micro = page('<div itemscope><meta itemprop="telephone" content="+52 55 0000 0000"><p>Hola</p></div>');
fail(micro, "+52 55 0000 0000", "+52 99 9999 9999", "Cambia el saludo");
console.log("✓ JSON-LD: telephone y sameAs nuevos deben venir del cliente");

// verifyChange: precio o teléfono nuevos en el texto visible.
const inspection = text => {
  const snapshot = { title: "A", bodyText: text, headings: [], sections: [], images: [] };
  return { success: true, snapshot, pages: { "index.html": { snapshot, browserErrors: [], failedRequests: [] } }, browserErrors: [], failedRequests: [] };
};

async function main() {
  const before = inspection("Plan básico $500\nTel 55 0000 0000");
  let result = await verifyChange("Cambia el nombre del plan", before, inspection("Plan básico $999\nTel 55 0000 0000"));
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.includes("$999")), JSON.stringify(result.issues));
  result = await verifyChange("Cambia el precio del plan a $999", before, inspection("Plan básico $999\nTel 55 0000 0000"));
  assert.ok(!result.issues.some(issue => issue.includes("$999")), JSON.stringify(result.issues));
  result = await verifyChange("Cambia el precio", before, inspection("Plan básico $1,200.00\nTel 55 0000 0000"), "CONTENIDO OFICIAL DEL CLIENTE:\nPlan básico: 1200 pesos\n\n");
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Cambia el texto", before, inspection("Plan básico $500\nTel 55 9876 5432"));
  assert.ok(result.issues.some(issue => issue.includes("55 9876 5432")), JSON.stringify(result.issues));
  result = await verifyChange("Pon el teléfono +52 55 9876-5432", before, inspection("Plan básico $500\nTel 55 9876 5432"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  // Fechas, temporadas y formatos de precio pedidos no son datos inventados.
  result = await verifyChange("Cambia la fecha del evento al 12 de marzo de 2025", inspection("Evento 01-02-2024"), inspection("Evento 12-03-2025"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Actualiza la temporada", inspection("Temporada 2024-2025"), inspection("Temporada 2025-2026"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Sube el precio a 15 mil pesos", inspection("Plan $10,000"), inspection("Plan $15,000"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Agrega el signo de pesos", inspection("Plan 500 MXN"), inspection("Plan $500 MXN"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  console.log("✓ verifyChange: precios y teléfonos no pedidos se rechazan");
}

main().catch(error => { console.error(error); process.exit(1); });
