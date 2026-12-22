// Limpieza de tickets/correos y filtros de inglés y pedido vago (funciones puras, sin Ollama).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { cleanTicket, isEnglish, vagueRequest, splitImpossible } = require("../agente/ticket");

assert.equal(isEnglish("Change the phone number only on the contact page to 555-1234"), true);
assert.equal(isEnglish('cambia el botón a "Book now"'), false);
assert.equal(isEnglish('pon "Welcome to our home" en el título'), false);
assert.equal(isEnglish("cambia el header please"), false);

assert.ok(vagueRequest("mejora la portada", false)?.example);
assert.ok(vagueRequest("hazla más bonita", false)?.message);
assert.equal(vagueRequest("mejora el título: pon \"Hola\"", false), null);
assert.equal(vagueRequest("cambia el color del botón a azul", false), null);
assert.equal(vagueRequest("mejora la portada", true), null);

const email = [
  "Hola Ana,",
  "",
  "Cambia el teléfono del pie de página a 555-9876.",
  "",
  "Saludos,",
  "Juan Pérez",
  "",
  "El lun, 1 dic 2025 a las 10:00, X escribió:",
  "> Hola Juan, ¿qué necesitas?",
  "> Ana"
].join("\n");
assert.deepEqual(cleanTicket(email), { text: "Cambia el teléfono del pie de página a 555-9876.", cleaned: true });
assert.equal(cleanTicket("Cambia el color a rojo\n\nGracias, y cambia el título a \"Hola\"").cleaned, false);
assert.equal(cleanTicket("Cambia el color a rojo\n-- \nJuan\nTel 555").text, "Cambia el color a rojo");
assert.equal(cleanTicket("Pon el logo nuevo\n-----Original Message-----\nFrom: x").text, "Pon el logo nuevo");
assert.equal(cleanTicket("Pon el logo nuevo\nDe: Ana <a@b.c>\nEnviado: lunes\nAsunto: x").text, "Pon el logo nuevo");
assert.equal(cleanTicket("Pon el logo nuevo\nEnviado desde mi iPhone").text, "Pon el logo nuevo");
assert.equal(cleanTicket("Cambia el teléfono a 555-1234.\r\n\r\nDe: Ana <a@x.com>\r\nEnviado el: lunes, 1 de diciembre de 2025 10:00\r\nPara: soporte\r\n\r\nPon el horario de 9 a 18.").text, "Cambia el teléfono a 555-1234.");
assert.equal(cleanTicket("Cambia el teléfono a 555-1234.\n\nEl lun, 1 dic 2025 a las 10:00, Juan Pérez Gómez (<juan.perez@empresa.com>)\nescribió:\n\n> viejo").text, "Cambia el teléfono a 555-1234.");
// La despedida no se lleva un pedido que sigue debajo ni el texto que hay que poner.
for (const text of ["Cambia el título a Casa Ana\nGracias.\nTambién cambia el teléfono a 555-9999", "Cambia el título del pie de página a:\nMuchas gracias"]) assert.deepEqual(cleanTicket(text), { text, cleaned: false });
assert.equal(cleanTicket("Cambia el color a rojo\n\nSaludos,\nAna Pérez\nVentas\nTel 555").text, "Cambia el color a rojo");
assert.equal(cleanTicket("Cambia el color a rojo\nGracias.\nCambia el teléfono a 555\nSaludos,\nAna").text, "Cambia el color a rojo\nGracias.\nCambia el teléfono a 555");
for (const more of ["También cámbiame el teléfono a 555-9999", "Ponle el teléfono 555", "El teléfono también debe ser 555", "Además necesito que actualicen el teléfono", "Quisiera el teléfono en el pie", "Y arregla el teléfono: 555", "Por favor cambien el teléfono", "Sustituye el logo por el nuevo", "Usa la foto nueva"]) {
  const text = `Cambia el color a rojo\nGracias.\n${more}`;
  assert.deepEqual(cleanTicket(text), { text, cleaned: false }, more);
}
for (const signature of ["Ana Pérez\nMiami, FL, USA\nTel 5", "Ana\nEste mensaje incluye información confidencial, elimina este correo.", "Ana\nHaz clic aquí: x.com", "Ana\nAgencia Pon tu Marca", "Ana Ponce\nCreaciones Ana\nQuito, Ecuador"])
  assert.equal(cleanTicket(`Cambia el color a rojo\n\nSaludos,\n${signature}`).text, "Cambia el color a rojo", signature);
assert.equal(cleanTicket("Cambia el logo por este:\n\nSaludos\nAna Pérez\nTel 555").text, "Cambia el logo por este:", "los dos puntos no salvan una firma");
assert.equal(cleanTicket("Pon en el pie:\n\nMuchas gracias").cleaned, false);
assert.equal(cleanTicket("Cambia el color a rojo\nGracias\nAna\n\nEl lun, 1 dic 2025, Soporte escribió:\n> Cambia el logo").text, "Cambia el color a rojo", "un verbo del hilo anterior no cuenta");
assert.equal(vagueRequest("Agrega la sección 'Mejora tu hogar' debajo del hero", false), null);
assert.equal(vagueRequest("Agrega la sección ‘Mejora tu hogar’ debajo del hero", false), null);
assert.equal(vagueRequest("Agrega el link a aloika.com/precios y mejora el texto del botón", false), null);
assert.deepEqual(cleanTicket("Saludos"), { text: "Saludos", cleaned: false });
// Falsos positivos de tickets reales: ante la duda, el pedido pasa.
for (const text of ["mejora el contraste del botón de reservar", "optimiza las imágenes de la galería", "agrega: Innovación, Mejora continua, Servicio", "haz el logo más grande, que se vea mejor"]) assert.equal(vagueRequest(text, false), null, text);
for (const text of ["mejora la portada", "hazla más bonita", "mejora el sitio por favor"]) assert.ok(vagueRequest(text, false), text);
// Cambiar algo sin decir qué ni a qué: antes llegaba al modelo y gemma inventó "V3.3" -> "Luna".
for (const text of ["Necesito cambiar una palabra", "cambia un texto", "quiero modificar algo", "cambia el color", "Hola, ¿pueden cambiar una frase de la página?", "Cambia los colores por favor."]) assert.ok(vagueRequest(text, false), text);
for (const text of ["Cambia el título principal a Bienvenidos a Aloika", "Cambia el teléfono del pie a 555-1234", "Cambia la palabra Hola por Bienvenidos", "cambia el color del botón", "Necesito cambiar una palabra del título: Hola"]) assert.equal(vagueRequest(text, false), null, text);
assert.equal(vagueRequest("cambia el texto", true), null, "con imagen adjunta pasa como antes");
for (const text of ["Agrega el slogan: Taste the difference with our coffee", "Reemplaza 'Click here to update the page' con 'Haz clic'", "Pon Ana's Kitchen and Bar on the menu page"]) assert.equal(isEnglish(text), false, text);
assert.equal(isEnglish("Please change 'Haz clic aquí' to the new text on our page"), true);
const quoted = "En la portada cambia:\n> Bienvenidos a nuestra tienda\npor:\n> Bienvenidos a Casa Ana";
assert.deepEqual(cleanTicket(quoted), { text: quoted, cleaned: false });
assert.equal(cleanTicket("Cambia el título a Hola\n\n> Hola, ¿qué necesitas?\n> Ana").text, "Cambia el título a Hola");

assert.deepEqual(splitImpossible("Cambia el teléfono a 555-4321 y agrega una sección de testimonios"), { possible: "Cambia el teléfono a 555-4321", impossible: ["agrega una sección de testimonios"] });
assert.equal(splitImpossible("Agrega una sección nueva de testimonios en la portada"), null, "solo imposible: sigue como hoy");
assert.equal(splitImpossible('cambia el texto a "Agrega una sección y listo"'), null, "entre comillas");
assert.equal(splitImpossible("agrega una imagen del equipo y cambia el título a Hola"), null, "una imagen sí se puede");
assert.equal(splitImpossible("agrega un servicio igual a los otros y cambia el color a azul"), null, "repetir un bloque sí se puede");
assert.deepEqual(splitImpossible("Cambia el horario a 10 a 19 y agrega una sección de preguntas y respuestas")?.impossible, ["agrega una sección de preguntas y respuestas"]);
// Muchos saltos de línea seguidos no deben congelar el agente (el pedido llega hasta 3000 caracteres).
for (const breaks of ["\n".repeat(2900), "\r\n".repeat(1450), " \n".repeat(1450)]) {
  const started = Date.now();
  assert.deepEqual(splitImpossible(`Cambia el título a Hola${breaks}Agrega una sección de testimonios`), { possible: "Cambia el título a Hola", impossible: ["Agrega una sección de testimonios"] });
  assert.equal(splitImpossible(`Cambia el título${breaks}a Hola`), null); // sin verbo detrás de los saltos es el caso lento
  assert.ok(Date.now() - started < 1000, "splitImpossible tardó demasiado");
}
// El texto citado llega tal cual, con sus líneas en blanco.
for (const cita of ["Hola\n\nMundo\n\n\n  Fin", "Hola\r\n\r\nMundo"]) {
  assert.deepEqual(splitImpossible(`Cambia el texto a "${cita}"\n\nAgrega una sección de testimonios`), { possible: `Cambia el texto a "${cita}"`, impossible: ["Agrega una sección de testimonios"] });
}
// También con 2 MB de espacios o saltos, y dentro de una cita.
for (const piece of ["\n", "\r\n", " \n", " ", " y ", ", ", '"\n\n']) {
  const started = Date.now();
  splitImpossible(`Cambia el título${piece.repeat(2 * 1024 * 1024 / piece.length)}a Hola`);
  assert.ok(Date.now() - started < 1000, `splitImpossible tardó ${Date.now() - started} ms con ${JSON.stringify(piece)}`);
}
// Ante la duda no se separa: editar lo que ya hay, una cita sin cerrar, o una parte que pierde su contexto.
for (const text of ["cambia el título a Hola y pon secciones con más espacio", "cambia el título a Hola y pon testimonios en negrita", "cambia el texto a 'Hola, agrega una sección de testimonios", "agrega una sección nueva y cambia su fondo a azul", "En la portada, agrega una sección de testimonios y cambia el título a Hola"]) assert.equal(splitImpossible(text), null, text);

// Las instrucciones reales de las pruebas no deben cambiar ni bloquearse. Se leen del texto: cargar benchGemma.js arrancaría el bench real.
const literal = source => JSON.parse(`"${source}"`);
const benchText = fs.readFileSync(path.join(__dirname, "benchGemma.js"), "utf8");
const casesBlock = benchText.slice(benchText.indexOf("const CASES = ["), benchText.indexOf("\n];", benchText.indexOf("const CASES = [")));
const bench = [...casesBlock.matchAll(/^\s*\["((?:[^"\\]|\\.)*)"/gm), ...benchText.matchAll(/^CASES\.push\(\["((?:[^"\\]|\\.)*)"/gm)].map(match => literal(match[1]));
assert.equal(bench.length, 18);
// El caso 18 es el pedido mixto de esta prueba: el único que sí se separa.
assert.ok(splitImpossible(bench.pop()));

const CALL = /(?:instruction:\s*|\b(?:handleChange|performChange|runChange|startChange|verifyChange|singlePageRequest|prepare|namedPages|selectContext|strip|check)\(\s*)"((?:[^"\\]|\\.)*)"/g;
const existing = new Set();
for (const file of fs.readdirSync(__dirname).filter(name => /^test.*\.js$/.test(name) && name !== "testTicket.js")) {
  const source = fs.readFileSync(path.join(__dirname, file), "utf8");
  for (const match of source.matchAll(CALL)) existing.add(literal(match[1]));
  // Pedidos que llegan por otros caminos (page.fill, pass/fail, for-of de testEncoding): todo literal que empieza con verbo de pedido.
  for (const match of source.matchAll(/"((?:Cambia|Pon|Quita|Agrega|Añade|Reemplaza|Elimina|Aumenta|En (?:la|el|servicios))\b(?:[^"\\\n]|\\.)*)"/g)) existing.add(literal(match[1]));
}
console.log(`Instrucciones revisadas: benchGemma.js = ${bench.length}, pruebas existentes = ${existing.size} (únicas)`);
assert.ok(existing.size > 150, "se esperaban más instrucciones en las pruebas existentes");

// Rellenos que no pasan por POST /api/change (verifyChange en testLinkSafety, estado guardado en testPublicAccess):
// como pedido de un cliente sí son vagos.
const PLACEHOLDERS = new Set(["Cambia el texto", "Cambia el color"]);
for (const instruction of [...bench, ...existing]) {
  assert.deepEqual(cleanTicket(instruction), { text: instruction, cleaned: false }, instruction);
  assert.equal(isEnglish(instruction), false, instruction);
  if (!PLACEHOLDERS.has(instruction)) assert.equal(vagueRequest(instruction, false), null, instruction);
  assert.equal(splitImpossible(instruction), null, instruction);
}

console.log("OK testTicket");
