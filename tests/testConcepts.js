// Conceptos del cliente (pick) e índice de páginas etiquetado del prompt del editor (funciones puras, sin Ollama).
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueban funciones puras
const { pick } = require("../agente/concepts");
const { buildEditorPrompt, selectContext } = require("../agente/server");

// Las 16 instrucciones de CASES de tests/benchGemma.js, copiadas: cargarlo arrancaría el bench real contra Ollama.
const CASES = [
  "Cambia el título principal de la portada por \"Diseño web en Monterrey\"",
  "En la portada cambia el texto \"Soluciones para tu negocio.\" por \"Creamos sitios rápidos y modernos.\"",
  "En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos",
  "Cambia el teléfono 555-1234 por 555-9876 en todas las páginas",
  "Cambia el color de fondo del encabezado a verde oscuro #1b5e20",
  "Cambia el texto del menú Blog por Noticias en todas las páginas",
  "En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"",
  "En el artículo del blog cambia el título Primer artículo por Lanzamos nuestra nueva web",
  "Cambia el título de la pestaña de la página de servicios a \"Servicios | Mi Empresa Monterrey\"",
  "En la página de contacto agrega el correo hola@miempresa.com debajo del horario",
  "Cambia el título principal de la portada por \"Bienvenidos a Panadería Sol\"",
  "Reemplaza la foto del equipo por la imagen adjunta",
  "Aumenta el margen del contenido principal (main) a 40px",
  "Agrega una sección nueva de testimonios en la portada",
  "En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"",
  "Cambia el teléfono 555-1234 por 555-9876 en todas las páginas"
];
const names = request => [...pick(request).matchAll(/^(IMAGEN|TEXTO|ESTILO|MENÚ):/gm)].map(match => match[1]);
const all = CASES.map(names);
console.log(all.map((list, i) => `${i + 1}: ${list.join(", ") || "(ninguno)"}`).join("\n"));

assert.ok(!all[4].includes("IMAGEN"), "5: 'color de fondo' no es una imagen");
assert.deepEqual(all[12], ["ESTILO"]);
assert.ok(all[10].includes("TEXTO"));
assert.ok(all[5].includes("MENÚ"));
assert.ok(all[11].includes("IMAGEN"));
assert.equal(pick("hola"), "");

// Índice etiquetado: el " | " del <title> ya no se confunde con el separador del índice.
const page = (title, h1) => `<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${h1}</h1></body></html>`;
const site = { "index.html": page("Inicio | Mi Empresa", "Bienvenidos"), "contacto.html": page("Contacto | Mi Empresa", "Hablemos <span>hoy</span>") };
const { contextFiles, pageIndex } = selectContext(CASES[0], site);
assert.equal(pageIndex, "- index.html: pestaña «Inicio | Mi Empresa», h1 «Bienvenidos»\n- contacto.html: pestaña «Contacto | Mi Empresa», h1 «Hablemos hoy»");

const [system, user] = buildEditorPrompt(CASES[0], contextFiles, pageIndex);
assert.ok(user.content.startsWith("CÓMO FUNCIONA LO QUE SE PIDE:\nTEXTO:"));
assert.ok(user.content.includes(`PÁGINAS DEL SITIO (solo para saber qué archivo es cada página; NO es una lista de cambios):\n${pageIndex}\n\n`));
assert.ok(!system.content.includes("CÓMO FUNCIONA"));
// El system no depende de la solicitud: así Ollama reutiliza su caché de prefijo.
assert.equal(buildEditorPrompt(CASES[12], contextFiles, pageIndex)[0].content, system.content);
assert.ok(!buildEditorPrompt(CASES[13], contextFiles, pageIndex)[1].content.includes("CÓMO FUNCIONA"));

console.log("PASS: conceptos por solicitud e índice de páginas etiquetado");
