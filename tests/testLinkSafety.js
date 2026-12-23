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
// Sin "//" parece una ruta del sitio, pero en un sitio por http va a otro dominio.
for (const trampa of ["https:evil.example", " https:/evil.example/x", "ht\ntps:evil.example", "http:contacto.html"]) {
  fail(wa, "https://pagos.com/pagar", trampa, "Cambia el texto del botón Pagar");
}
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
fail(form, "https://formspree.io/f/abc", "https:evil.example", "Cambia el texto");
fail(form, 'value="gracias.html"', 'value="https:evil.example"', "Cambia el mensaje");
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

// AC 1: perfil de red social pedido como @usuario; una publicación no.
const redes = page('<a href="#">Instagram</a>');
pass(redes, 'href="#"', 'href="https://www.instagram.com/panaderiasol/"', "Pon el enlace de mi Instagram @panaderiasol");
pass(redes, 'href="#"', 'href="https://www.tiktok.com/@panaderiasol"', "Mi TikTok es @PanaderiaSol");
fail(redes, 'href="#"', 'href="https://instagram.com/otra"', "Pon el enlace de mi Instagram @panaderiasol");
fail(redes, 'href="#"', 'href="https://instagram.com/p/panaderiasol"', "Pon el enlace de mi Instagram @panaderiasol");
console.log("✓ AC1: @usuario aprueba su perfil, no otro ni una publicación");

// AC 2: dominio propio sin canonical: un enlace absoluto del original a una página del sitio lo identifica.
const propio = { "index.html": '<!DOCTYPE html><html><head><title>A</title></head><body><a href="https://tacoslupita.mx/servicios.html">Servicios</a><a href="https://pagos.com/x">Pagar</a></body></html>', "servicios.html": "<!DOCTYPE html><html><head><title>S</title></head><body><p>S</p></body></html>" };
pass(propio, "servicios.html\">", "servicios.html#precios\">", "Que Servicios lleve a la sección de precios");
pass(propio, "https://pagos.com/x", "https://tacoslupita.mx/promociones.html", "Que Pagar lleve a promociones");
fail(propio, "https://pagos.com/x", "https://evil.mx/servicios.html", "Que Pagar lleve a servicios");
// La raíz de otro sitio (PayPal, Facebook, wa.me) no lo vuelve propio.
const raiz = page('<a href="https://www.paypal.com/">PayPal</a><a href="https://wa.me/">WA</a><a href="https://pagos.com/pagar">Pagar</a><a href="https://wa.me/525500000000">W</a>');
fail(raiz, "https://pagos.com/pagar", "https://www.paypal.com/donate?hosted_button_id=ATTACKER1", "Cambia el texto del botón");
fail(raiz, "wa.me/525500000000", "wa.me/525599999999", "Cambia el texto del botón");
console.log("✓ AC2: el dominio propio sale de sus enlaces absolutos a páginas del sitio");

// AC 4: dominio con acentos escrito por el cliente.
pass(redes, 'href="#"', 'href="https://panadería.mx/"', "Que lleve a panadería.mx");
pass(redes, 'href="#"', 'href="https://xn--panadera-i2a.mx/menu"', "Que lleve a panadería.mx/menu");
console.log("✓ AC4: dominios con acentos (IDN)");

// AC 5: otra lada, otro país u otro número antepuesto ya no pasan.
pass(wa, "wa.me/525500000000", "wa.me/5215512345678", "Cambia el WhatsApp a 55 1234 5678");
fail(wa, "wa.me/525500000000", "wa.me/5215599999999", "Cambia el WhatsApp a 55 1234 5678");
pass(wa, "wa.me/525500000000", "wa.me/525512345678", "Cambia el WhatsApp a +52 55 1234 5678");
fail(wa, "wa.me/525500000000", "wa.me/523312345678", "Cambia el WhatsApp a 55 1234 5678");
// Un número de 7 no aprueba otro más largo que termina igual.
fail(page('<a href="tel:5500000">Tel</a>'), "tel:5500000", "tel:91234567", "Mi teléfono es 1234567");
fail(wa, "wa.me/525500000000", "wa.me/19995551234", "Llámanos al 555-1234");
console.log("✓ AC5: el teléfono se compara con 10 dígitos");

// AC 6: URL de cualquier clave del JSON-LD, faxNumber y price.
const ld2 = page('<meta property="og:image" content="https://a.mx/img/logo.png"><script type="application/ld+json">{"@type":"Restaurant","logo":"https://a.mx/img/logo.png","hasMenu":"https://a.mx/menu","faxNumber":"55 0000 0000","offers":{"@type":"Offer","price":"100"}}</script><p>Plan $100</p>');
fail(ld2, "https://a.mx/menu", "https://evil.example/menu", "Cambia el saludo");
pass(ld2, "https://a.mx/menu", "https://menus.mx/sol", "El menú está en menus.mx/sol");
fail(ld2, "https://a.mx/img/logo.png", "https://evil.example/logo.png", "Cambia el logo");
// Logo recién subido escrito en absoluto con el dominio del sitio: es una imagen conocida.
assert.deepEqual(editOnlyIssues(ld2, [{ file: "index.html", content: ld2["index.html"].replace("https://a.mx/img/logo.png", "https://a.mx/assets/uploads/logo.png") }], ["assets/uploads/logo.png"], "Cambia el logo"), []);
fail(ld2, "55 0000 0000", "55 9999 9999", "Cambia el saludo");
fail(ld2, '"price":"100"', '"price":"999"', "Cambia el saludo");
pass(ld2, '"price":"100"', '"price":"250"', "El plan ahora cuesta 250");
pass(ld2, "Offer\",\"price\":\"100\"}}</script><p>Plan $100", "Offer\",\"price\":\"120\"}}</script><p>Plan $120", "Sube el plan");
const micro2 = page('<div itemscope><meta itemprop="price" content="100"><p>Plan</p></div>');
fail(micro2, 'content="100"', 'content="999"', "Cambia el plan");
// schema.org es vocabulario; repetir una Offer igual copia valores que ya estaban.
const oferta = page('<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","offers":{"@type":"Offer","availability":"https://schema.org/InStock","price":"25"}}</script><p>Pan $25</p>');
pass(oferta, "InStock", "OutOfStock", "Marca el pan como agotado");
// Precio: un solo monto y que apareció nuevo en la página; 89.90 y 89.9 son el mismo.
fail(ld2, '"price":"100"', '"price":"100-999"', "Cambia el saludo");
const decimales = page('<script type="application/ld+json">{"@type":"Offer","price":89.90}</script><p>Pan $89.90</p><footer>© 2025</footer>');
pass(decimales, "89.90}</script><p>Pan $89.90", "99.90}</script><p>Pan $99.90", "Sube el pan a $99.90");
fail(decimales, "89.90}", "2025}", "Cambia el saludo");
// Logo subido escrito con el dominio del valor que reemplaza, sin canonical ni og:image.
const logo = page('<script type="application/ld+json">{"@type":"Organization","logo":"https://cliente.mx/img/logo.png"}</script><img src="img/logo.png" alt="l">');
assert.deepEqual(editOnlyIssues(logo, [{ file: "index.html", content: logo["index.html"].replace("https://cliente.mx/img/logo.png", "https://cliente.mx/assets/uploads/logo2.png").replace('src="img/logo.png"', 'src="assets/uploads/logo2.png"') }], ["assets/uploads/logo2.png"], "Cambia el logo por el que subí"), []);
console.log("✓ AC6: URL de cualquier clave, faxNumber y price del JSON-LD");

// AC 7: _redirect, _url y _autoresponse.
const spark = page('<form action="https://submit-form.com/abc123" method="post"><input type="hidden" name="_redirect" value="gracias.html"><input type="hidden" name="_autoresponse" value="Gracias, te llamamos"><button>Enviar</button></form>');
fail(spark, 'value="gracias.html"', 'value="https://evil.example/"', "Cambia el texto");
pass(spark, 'value="gracias.html"', 'value="exito.html"', "Cambia la página de gracias");
fail(spark, "Gracias, te llamamos", "Gracias, llámanos al 55 9999 8888 o visita evil.example", "Cambia la respuesta");
fail(spark, "Gracias, te llamamos", "Gracias, visita https://evil.example", "Cambia la respuesta");
pass(spark, "Gracias, te llamamos", "Gracias, llámanos al 55 1234 5678", "Que la respuesta diga que nos llamen al 55 1234 5678");
fail(spark, "Gracias, te llamamos", "Gracias, paga en evil.example/pago", "Cambia la respuesta");
fail(spark, "Gracias, te llamamos", "Gracias, escribe a pagos@evil.example", "Cambia la respuesta");
fail(spark, "Gracias, te llamamos", "Gracias, llama al 55/9999/8888", "Cambia la respuesta");
pass(spark, "Gracias, te llamamos", "Gracias, visita https://cliente.mx.", "Que la respuesta invite a visitar cliente.mx");
pass(spark, "Gracias, te llamamos", "Gracias, promo válida hasta 31-12-2025", "Que la respuesta diga la vigencia de la promo");
console.log("✓ AC7: _redirect y _autoresponse");

// AC 9: un externo que vive en OTRA página no se acepta por estar en el sitio.
const dos = { "index.html": '<!DOCTYPE html><html><head><title>A</title></head><body><a href="https://pagos.com/x">Pagar</a></body></html>', "otra.html": '<!DOCTYPE html><html><head><title>B</title></head><body><a href="https://otro-proveedor.com/y">Y</a><a href="servicios.html">S</a></body></html>' };
fail(dos, "https://pagos.com/x", "https://otro-proveedor.com/y", "Cambia el texto del botón");
pass(dos, "https://pagos.com/x", "otra.html", "Que Pagar lleve a otra página");
pass(dos, "https://pagos.com/x", "https://otro-proveedor.com/y", "Que Pagar lleve a otro-proveedor.com/y");
// El teléfono del sitio sí puede pasar a otra página.
pass({ ...dos, "otra.html": dos["otra.html"].replace("servicios.html", "tel:+525512345678"), "index.html": dos["index.html"] }, "https://pagos.com/x", "tel:+525512345678", "Pon el botón de llamar igual que en la otra página");
console.log("✓ AC9: un externo de otra página necesita estar pedido");

// AE 2: el perfil social de otra página sí puede pasar; un pago de otra página no.
const perfiles = { "index.html": '<!DOCTYPE html><html><head><title>A</title></head><body><a href="https://instagram.com/panaderiasol">IG</a><a href="https://pagos.com/x">Pagar</a></body></html>', "contacto.html": '<!DOCTYPE html><html><head><title>C</title></head><body><a href="#">IG</a></body></html>' };
const enContacto = (to, allowed) => editOnlyIssues(perfiles, [{ file: "contacto.html", content: perfiles["contacto.html"].replace('href="#"', `href="${to}"`) }], [], allowed);
assert.deepEqual(enContacto("https://instagram.com/panaderiasol", "Pon mi Instagram también en contacto"), []);
assert.ok(enContacto("https://pagos.com/x", "Pon el botón también en contacto").length > 0);
// Protocol-relative: //pagos.com/x de otra página también es externo (en main pasaba por knownLinks).
const relativo = { ...perfiles, "index.html": perfiles["index.html"].replace("https://pagos.com/x", "//pagos.com/x") };
assert.ok(editOnlyIssues(relativo, [{ file: "contacto.html", content: relativo["contacto.html"].replace('href="#"', 'href="//pagos.com/x"') }], [], "Pon el botón también en contacto").length > 0);
// Un redirector de red social (l.facebook.com/l.php?u=, youtube.com/redirect?q=) no es un perfil.
for (const shim of ["https://l.facebook.com/l.php?u=https%3A%2F%2Fpagos.com%2Fx", "https://www.youtube.com/redirect?q=https%3A%2F%2Fpagos.com%2Fx"]) {
  const conShim = { ...perfiles, "index.html": perfiles["index.html"].replace("https://pagos.com/x", shim) };
  assert.ok(editOnlyIssues(conShim, [{ file: "contacto.html", content: conShim["contacto.html"].replace('href="#"', `href="${shim}"`) }], [], "Cambia el horario").length > 0, shim);
}
console.log("✓ AE2: un perfil social de otra página pasa; un pago de otra página no");

// AE 3: _next, _redirect, _url y _webhook sin atajo por dominio.
const webhook = page('<a href="https://facebook.com/panaderia">FB</a><a href="https://cliente.mx/aviso">A</a><form action="https://formsubmit.co/a@cliente.mx" method="post"><input type="hidden" name="_redirect" value="gracias.html"><input type="hidden" name="_webhook" value="https://cliente.mx/hook"><button>Enviar</button></form>');
fail(webhook, 'value="gracias.html"', 'value="https://facebook.com/estafa"', "Cambia el texto");
fail(webhook, "https://cliente.mx/hook", "https://cliente.mx/otro-hook", "Cambia el texto");
pass(webhook, 'value="gracias.html"', 'value="https://cliente.mx/aviso"', "Cambia el texto"); // un enlace que el sitio ya tenía
// _next que ya iba al dominio del sitio puede pasar a otra de sus páginas.
const siguiente = { "index.html": '<!DOCTYPE html><html><head><title>A</title></head><body><a href="https://misitio.com/">Inicio</a><form action="https://formsubmit.co/a@misitio.com" method="post"><input type="hidden" name="_next" value="https://misitio.com/index.html"><button>Enviar</button></form></body></html>', "gracias.html": "<!DOCTYPE html><html><head><title>G</title></head><body><p>Gracias</p></body></html>" };
pass(siguiente, "https://misitio.com/index.html", "https://misitio.com/gracias.html", "Que después de enviar lleve a gracias.html");
fail(siguiente, "https://misitio.com/index.html", "https://misitio.com/pago-falso", "Cambia el texto");
console.log("✓ AE3: _redirect y _webhook solo a enlaces del sitio o pedidos");

// AE 4: index.html sola no vuelve propio un dominio.
const municipio = page('<a href="https://municipio.gob.mx/index.html">Municipio</a><a href="https://pagos.com/x">Pagar</a>');
fail(municipio, "https://pagos.com/x", "https://municipio.gob.mx/pago-falso", "Cambia el texto del botón");
const conImagen = page('<img src="https://tacoslupita.mx/img/a.jpg" alt="a"><a href="https://tacoslupita.mx/index.html">Inicio</a><a href="https://pagos.com/x">Pagar</a>');
assert.deepEqual(editOnlyIssues(conImagen, [{ file: "index.html", content: conImagen["index.html"].replace("https://pagos.com/x", "https://tacoslupita.mx/promos.html") }], ["https://tacoslupita.mx/img/a.jpg"], "Que Pagar lleve a promociones"), []);
// www. en el enlace y no en la imagen (o al revés) es el mismo host.
const conWww = page('<img src="https://tacoslupita.mx/img/a.jpg" alt="a"><a href="https://www.tacoslupita.mx/index.html">Inicio</a><a href="https://pagos.com/x">Pagar</a>');
assert.deepEqual(editOnlyIssues(conWww, [{ file: "index.html", content: conWww["index.html"].replace("https://pagos.com/x", "https://tacoslupita.mx/promos.html") }], ["https://tacoslupita.mx/img/a.jpg"], "Que Pagar lleve a promociones"), []);
// Página única: index.html#seccion es su propia navegación.
const unica = page('<a href="https://misitio.com/index.html#servicios">Servicios</a><a href="https://misitio.com/index.html#inicio">Contacto</a><section id="inicio"></section><section id="servicios"></section>');
pass(unica, "index.html#inicio", "index.html#contacto", "El botón Contacto debe llevar a la sección de contacto");
console.log("✓ AE4: index.html sola no basta; con una imagen del mismo host sí");

// AE 6: lowPrice/highPrice y URLs con IP en _autoresponse.
const rango = page('<script type="application/ld+json">{"@type":"AggregateOffer","lowPrice":"100","highPrice":"200"}</script><p>Desde $100</p>');
fail(rango, '"lowPrice":"100"', '"lowPrice":"5"', "Cambia el saludo");
pass(rango, '"lowPrice":"100"', '"lowPrice":"80"', "El precio más bajo ahora es 80");
fail(spark, "Gracias, te llamamos", "Gracias, entra a http://10.0.0.1/pago", "Cambia la respuesta"); // en main pasaba (pocos dígitos para teléfono)
// Quitar un servicio: highPrice pasa a otro precio que ya estaba en la página.
const servicios = page('<script type="application/ld+json">{"@type":"AggregateOffer","lowPrice":"50","highPrice":"300"}</script><p>Corte Q50 / Tinte Q200 / Keratina Q300</p>');
pass(servicios, '"highPrice":"300"}</script><p>Corte Q50 / Tinte Q200 / Keratina Q300', '"highPrice":"200"}</script><p>Corte Q50 / Tinte Q200', "Quita el servicio de keratina");
console.log("✓ AE6: lowPrice/highPrice y URLs con IP");

// AF 2: index.html#ancla solo cuenta si el id existe en el sitio.
const tramites = page('<a href="https://municipio.gob.mx/index.html#tramites">Trámites</a><a href="https://pagos.com/x">Pagar</a>');
fail(tramites, "https://pagos.com/x", "https://municipio.gob.mx/pago-falso", "Cambia el texto del botón");
// AF 3: el mismo https://dominio/index.html del sitio puede ir tal cual a otra página.
const inicio = { "index.html": '<!DOCTYPE html><html><head><title>A</title></head><body><a href="https://tacoslupita.mx/index.html">Inicio</a></body></html>', "contacto.html": '<!DOCTYPE html><html><head><title>C</title></head><body><a href="#">Inicio</a></body></html>' };
assert.deepEqual(editOnlyIssues(inicio, [{ file: "contacto.html", content: inicio["contacto.html"].replace('href="#"', 'href="https://tacoslupita.mx/index.html"') }], [], "Pon el botón Inicio en contacto"), []);
// AF 4: un _next que ya estaba en otro formulario del sitio se copia tal cual; a otra ruta, no.
const nextForm = '<form action="https://formsubmit.co/a@misitio.com" method="post"><input type="hidden" name="_next" value="https://misitio.com/gracias.html"><button>Enviar</button></form>';
const formularios = { "index.html": `<!DOCTYPE html><html><head><title>A</title></head><body>${nextForm}</body></html>`, "gracias.html": "<!DOCTYPE html><html><head><title>G</title></head><body><p>Gracias</p></body></html>", "servicios.html": '<!DOCTYPE html><html><head><title>S</title></head><body><form action="https://formsubmit.co/a@misitio.com" method="post"><input type="hidden" name="_next" value="gracias.html"><button>Enviar</button></form></body></html>' };
const enServicios = value => editOnlyIssues(formularios, [{ file: "servicios.html", content: formularios["servicios.html"].replace('value="gracias.html"', `value="${value}"`) }], [], "Pon el formulario igual que en inicio");
assert.deepEqual(enServicios("https://misitio.com/gracias.html"), []);
assert.ok(enServicios("https://misitio.com/pago-falso").length > 0);
// AF 6: highPrice puede pasar al price de otra offer del JSON-LD.
const ofertas = page('<script type="application/ld+json">{"@type":"AggregateOffer","lowPrice":"50","highPrice":"150","offers":[{"name":"Corte","price":"50"},{"name":"Color","price":"80"},{"name":"Tinte","price":"150"}]}</script><p>Servicios</p>');
pass(ofertas, '"highPrice":"150","offers":[{"name":"Corte","price":"50"},{"name":"Color","price":"80"},{"name":"Tinte","price":"150"}]', '"highPrice":"80","offers":[{"name":"Corte","price":"50"},{"name":"Color","price":"80"}]', "Quita el tinte");
// AF 7: //misitio.com/menu.html vuelve propio el dominio igual que https://.
const relativoPropio = page('<a href="//misitio.com/menu.html">Menú</a><a href="https://pagos.com/x">Pagar</a>');
relativoPropio["menu.html"] = "<!DOCTYPE html><html><head><title>M</title></head><body></body></html>";
pass(relativoPropio, "https://pagos.com/x", "https://misitio.com/promos.html", "Que Pagar lleve a promociones");
console.log("✓ AF: ancla con id, index.html conocido, _next conocido, offers y //dominio");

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

  // AC 3: subpágina sin snapshot ANTES: su texto original es la base.
  const conSub = text => { const insp = inspection("Inicio"); insp.pages["menu.html"] = { snapshot: text == null ? null : { title: "M", bodyText: text, headings: [], sections: [], images: [] }, browserErrors: [], failedRequests: [] }; return insp; };
  result = await verifyChange("Cambia el título del inicio", conSub(null), conSub("Tacos $85\nTel 55 1234 5678"), "", { before: "Tacos $85 Tel 55 1234 5678" });
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Cambia el título del inicio", conSub(null), conSub("Tacos $85"));
  assert.equal(result.approved, false);
  console.log("✓ AC3: una página que no cargó ANTES usa su HTML original");

  // AC 5 en el texto visible.
  result = await verifyChange("Cambia el teléfono a 55 1234 5678", before, inspection("Plan básico $500\nTel 33 1234 5678"));
  assert.ok(result.issues.some(issue => issue.includes("33 1234 5678")), JSON.stringify(result.issues));
  result = await verifyChange("Cambia el teléfono a 55 1234 5678", before, inspection("Plan básico $500\nTel +52 55 1234 5678"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  // Un número de 8 (Guatemala) pegado a otro en el texto no se marca.
  result = await verifyChange("Cambia el título", inspection("Llámanos: 2234 5678 (9 a 18 h)"), inspection("Llámanos: 2234 5678 (9 a 18 h)\nNuevo título"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Cambia el nombre", inspection("Casa en $1.250.000"), inspection("Casa en $1.250.000\nTel 555 125 0000"));
  assert.equal(result.approved, false);
  console.log("✓ AC5: verifyChange compara 10 dígitos");

  // AC 8: meta description y og:description.
  result = await verifyChange("Cambia el texto", before, before, "", { before: "Panadería", after: "Panadería, llama al 55 9999 8888" });
  assert.ok(result.issues.some(issue => issue.includes("55 9999 8888")), JSON.stringify(result.issues));
  console.log("✓ AC8: un teléfono inventado en la description se rechaza");

  // AC 10: Q, MXN, USD, GTQ.
  for (const text of ["Plan Q150", "Plan Q. 150", "Plan 150 MXN", "Plan 150 USD", "Plan 150 GTQ"]) {
    result = await verifyChange("Cambia el nombre", inspection("Plan"), inspection(text));
    assert.ok(result.issues.some(issue => issue.includes("150")), `${text}: ${JSON.stringify(result.issues)}`);
  }
  result = await verifyChange("El plan cuesta 150 quetzales", inspection("Plan"), inspection("Plan Q150"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await verifyChange("Cambia el título", inspection("Resultados"), inspection("Resultados Q3"));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  console.log("✓ AC10: montos con Q, MXN, USD y GTQ");

  // AE 1: "Q.50" son 50 quetzales, no 0.50: un cambio ajeno no se rechaza.
  result = await verifyChange("cambia el horario", inspection("Corte Q.50\nHorario 9 a 18"), inspection("Corte Q.50\nHorario 10 a 19"));
  assert.deepEqual(result.issues, []);
  result = await verifyChange("cambia el horario", inspection("Corte Q. 25\nHorario 9 a 18"), inspection("Corte Q. 25\nHorario 10 a 19"));
  assert.deepEqual(result.issues, []);
  console.log("✓ AE1: Q.50 y Q. 25 no se leen como centavos");

  // AE 5: código delante y en minúsculas; "q3" no es monto.
  for (const text of ["Plan USD 150", "Plan GTQ 150", "Plan 150 usd", "Plan mxn 150"]) {
    result = await verifyChange("Cambia el nombre", inspection("Plan"), inspection(text));
    assert.ok(result.issues.some(issue => issue.includes("150")), `${text}: ${JSON.stringify(result.issues)}`);
  }
  for (const text of ["Resultados q3", "Resultados del q12"]) {
    result = await verifyChange("Cambia el título", inspection("Resultados"), inspection(text));
    assert.deepEqual(result.issues, [], text);
  }
  console.log("✓ AE5: USD/GTQ/MXN delante o detrás, sin importar mayúsculas");

  // AF 1: "USD 150 mil" que ya estaba no es inventado; uno nuevo sí.
  result = await verifyChange("cambia el horario", inspection("Casas desde USD 150 mil\nHorario 9 a 18"), inspection("Casas desde USD 150 mil\nHorario 10 a 19"));
  assert.deepEqual(result.issues, []);
  result = await verifyChange("Cambia el título", inspection("Casas"), inspection("Casas desde USD 150 mil"));
  assert.ok(result.issues.some(issue => issue.includes("150")), JSON.stringify(result.issues));
  console.log("✓ AF1: \"USD 150 mil\" se compara como 150000");
}

main().catch(error => { console.error(error); process.exit(1); });
