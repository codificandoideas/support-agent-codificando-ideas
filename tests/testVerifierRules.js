// Reglas deterministas del verificador con gemma simulado que siempre aprueba:
// - "X por Y" aplicado sobre otro texto o a medias con "en todas las páginas" (caso 6 del bench: "Blog por Noticias"
//   puso Noticias en el <h1> del artículo, dejó el menú igual y gemma lo aprobó).
// - namedPages: qué páginas nombra la solicitud (textos de CASES de tests/benchGemma.js copiados: cargarlo arranca el bench real).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.OLLAMA_URL = "http://127.0.0.1:1/mock";
process.env.OLLAMA_MODEL = "test-model";

const originalFetch = global.fetch;
global.fetch = async (url, options) => {
  if (!String(url).includes("/mock")) return originalFetch(url, options);
  const content = JSON.stringify({ approved: true, issues: [], review: "Se cumplió la solicitud.", verifiedTasks: [], unverifiedTasks: [] });
  return { ok: true, status: 200, json: async () => ({ message: { content }, done_reason: "stop" }), text: async () => "" };
};

const { verifyChange, namedPages } = require("../agente/changeVerifier");

// bodyText como lo da innerText: el nav en una línea, luego <main> y el pie.
const FIXTURE = path.join(__dirname, "fixtures", "sitio-multi");
const PAGES = ["index.html", "servicios.html", "contacto.html", "blog/post.html"];
const visible = html => html.match(/<body>([\s\S]*)<\/body>/)[1].replace(/<nav>[\s\S]*?<\/nav>/, nav => nav.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())
  .replace(/<[^>]+>/g, "").split("\n").map(line => line.trim()).filter(Boolean).join("\n");
const inspect = files => {
  const pages = Object.fromEntries(PAGES.map(file => [file, {
    snapshot: { title: files[file].match(/<title>(.*)<\/title>/)[1], bodyText: visible(files[file]), headings: [], sections: [], images: [] },
    browserErrors: [], failedRequests: []
  }]));
  return { success: true, snapshot: pages["index.html"].snapshot, pages, browserErrors: [], failedRequests: [] };
};
const original = Object.fromEntries(PAGES.map(file => [file, fs.readFileSync(path.join(FIXTURE, file), "utf8")]));
const edited = (changes) => Object.fromEntries(PAGES.map(file => [file, (changes[file] || []).reduce((text, [from, to]) => text.replace(from, to), original[file])]));
const navBlog = /(blog\/post\.html">)Blog</;
const BEFORE = inspect(original);
const check = (instruction, changes) => verifyChange(instruction, BEFORE, inspect(edited(changes)));

const CASE6 = "Cambia el texto del menú Blog por Noticias en todas las páginas";
const h1 = { "blog/post.html": [["<h1>Primer artículo</h1>", "<h1>Noticias</h1>"]] };
const navIn = files => Object.fromEntries(files.map(file => [file, [[navBlog, "$1Noticias<"]]]));

async function main() {
  let result = await check(CASE6, h1);
  assert.equal(result.approved, false);
  assert.ok(result.issues.some(issue => issue.includes("blog/post.html") && issue.includes("Primer artículo")), JSON.stringify(result.issues));
  console.log("✓ caso 6 con solo el <h1> cambiado no se aprueba");

  const all = navIn(PAGES);
  result = await check(CASE6, { ...all, "blog/post.html": [...all["blog/post.html"], ...h1["blog/post.html"]] });
  assert.ok(result.issues.some(issue => issue.includes("Primer artículo")), JSON.stringify(result.issues));
  console.log("✓ caso 6 con nav y <h1> no se aprueba");

  result = await check(CASE6, all);
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  console.log("✓ caso 6 con solo el nav en las 4 páginas se aprueba");

  result = await check(CASE6, navIn(["index.html", "servicios.html"]));
  assert.equal(result.approved, false);
  for (const file of ["contacto.html", "blog/post.html"]) {
    assert.ok(result.issues.includes(`En ${file} sigue "blog": la solicitud pide cambiarlo por "noticias" en todas las páginas.`), JSON.stringify(result.issues));
  }
  console.log("✓ nav cambiado en 2 de 4 páginas con 'en todas las páginas' no se aprueba");

  const phone = Object.fromEntries(PAGES.map(file => [file, [["tel:5551234", "tel:5559876"], ["555-1234", "555-9876"]]]));
  result = await check("Cambia el teléfono 555-1234 por 555-9876 en todas las páginas", phone);
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  result = await check("Cambia el teléfono por 555-9876", phone);
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  console.log("✓ teléfono bien cambiado (con o sin el número viejo en la solicitud) se aprueba con 'Tel:' intacto");

  result = await check("En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos",
    { "contacto.html": [["<h1>Contacto</h1>", "<h1>Hablemos</h1>"], ["9 a 18", "10 a 19"]] });
  assert.ok(!result.issues.some(issue => issue.includes("que no se pidió") || issue.includes("sigue \"")), JSON.stringify(result.issues));
  assert.equal(result.approved, true, JSON.stringify(result.issues));
  console.log("✓ caso 3 bien hecho en el <h1> no da issue");

  // Encontrados en revisión: solicitudes combinadas, frases de varias palabras y X que comparte palabras con Y.
  const ok = [
    ["Cambia el menú Blog por Noticias y el título Primer artículo por Últimas noticias",
      { ...all, "blog/post.html": [...all["blog/post.html"], ["<h1>Primer artículo</h1>", "<h1>Últimas noticias</h1>"]] }],
    ["Cambia Blog por Noticias en el menú y cambia \"Novedades de la empresa.\" por \"Noticias de la empresa.\"",
      { ...all, "blog/post.html": [...all["blog/post.html"], ["Novedades de la empresa.", "Noticias de la empresa."]] }],
    ["Cambia Mi Empresa por Panadería Sol en todas las páginas",
      Object.fromEntries(PAGES.map(file => [file, [[/Mi Empresa/g, "Panadería Sol"]]]))],
    ["Cambia \"Tel: 555-1234\" por \"WhatsApp 555-1234\" en todas las páginas",
      Object.fromEntries(PAGES.map(file => [file, [["Tel: <a", "WhatsApp <a"]]]))]
  ];
  for (const [instruction, changes] of ok) {
    result = await check(instruction, changes);
    assert.equal(result.approved, true, `${instruction}: ${JSON.stringify(result.issues)}`);
  }
  console.log("✓ solicitudes combinadas y frases de varias palabras bien hechas se aprueban");

  // gemma cambia otro enlace del menú: Inicio -> Noticias y Blog sigue.
  result = await check("Cambia el texto del menú Blog por Noticias", Object.fromEntries(PAGES.map(file => [file, [[/(index\.html">)Inicio</, "$1Noticias<"]]])));
  assert.equal(result.approved, false, "otro enlace del menú");
  console.log("✓ Noticias en otro enlace del menú no se aprueba");

  const nested = ["index.html", "blog/index.html", "contacto.html"];
  assert.deepEqual(namedPages("Cambia el título en blog/index.html", nested), ["blog/index.html"]);
  assert.deepEqual(namedPages("Cambia el título en index.html", nested), ["index.html"]);
  for (const text of ["En el menú agrega un enlace a la página de inicio", "Agrega un enlace a la portada en el footer"]) {
    assert.deepEqual(namedPages(text, PAGES), [], text);
  }
  assert.deepEqual(namedPages("cambia el título de la portada a X y en contacto pon el teléfono 555", ["index.html", "contacto.html", "servicios.html"]), ["index.html", "contacto.html"]);
  assert.deepEqual(namedPages("Cambia el horario en la contacto", PAGES), ["contacto.html"]);
  // Un texto citado o "en contacto con" no nombra una página.
  for (const text of ['Cambia el texto "Ponte en contacto con nosotros" por "Escríbenos"', "Cambia “Especialistas en servicios de limpieza” por “Hola”", "Ponte en contacto con nosotros: cambia el titulo"]) {
    assert.deepEqual(namedPages(text, ["index.html", "contacto.html", "servicios.html"]), [], text);
  }
  for (const text of ["pon el texto en negrita", "Cambia el título en index", "Cambia el título en blog/post.html", "cambia el texto en contactos"]) {
    assert.deepEqual(namedPages(text, ["index.html", "contacto.html", "blog.html"]), [], text);
  }
  // En una lista solo la primera página lleva "en" o "página"; lo que no es una página la corta.
  const lista = ["index.html", "contacto.html", "servicios.html", "blog.html", "blog/post.html"];
  for (const [text, expected] of [
    ["En contacto, servicios y blog.html cambia el horario", ["contacto.html", "servicios.html", "blog.html"]],
    ["En la página de contacto y la de inicio cambia el horario", ["index.html", "contacto.html"]],
    ["En contacto.html y blog/post.html.", ["contacto.html", "blog/post.html"]],
    ["En servicios.html cambia Contacto y Blog del menú", ["servicios.html"]],
    ["En servicios.html, contacto@sol.mx es el correo", ["servicios.html"]],
    ["En la portada, servicios debe decir Trabajos", ["index.html"]],
    ["Cambia el botón que lleva a la página de contacto y servicios", []]
  ]) assert.deepEqual(namedPages(text, lista), expected, text);
  console.log("✓ namedPages con carpetas y con la portada como destino de enlace");

  const CASES = [
    ["Cambia el título principal de la portada por \"Diseño web en Monterrey\"", ["index.html"]],
    ["En la portada cambia el texto \"Soluciones para tu negocio.\" por \"Creamos sitios rápidos y modernos.\"", ["index.html"]],
    ["En la página de contacto cambia el horario a 10 a 19 y el título Contacto por Hablemos", ["contacto.html"]],
    ["Cambia el teléfono 555-1234 por 555-9876 en todas las páginas", []],
    ["Cambia el color de fondo del encabezado a verde oscuro #1b5e20", []],
    ["Cambia el texto del menú Blog por Noticias en todas las páginas", []],
    ["En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"", ["servicios.html"]],
    ["En el artículo del blog cambia el título Primer artículo por Lanzamos nuestra nueva web", []],
    ["Cambia el título de la pestaña de la página de servicios a \"Servicios | Mi Empresa Monterrey\"", ["servicios.html"]],
    ["En la página de contacto agrega el correo hola@miempresa.com debajo del horario", ["contacto.html"]],
    ["Cambia el título principal de la portada por \"Bienvenidos a Panadería Sol\"", ["index.html"]],
    ["Reemplaza la foto del equipo por la imagen adjunta", []],
    ["Aumenta el margen del contenido principal (main) a 40px", []],
    ["Agrega una sección nueva de testimonios en la portada", ["index.html"]],
    ["En servicios.html cambia \"Diseño web y soporte.\" por \"Diseño web, tiendas en línea y soporte.\"", ["servicios.html"]],
    ["Cambia el teléfono 555-1234 por 555-9876 en todas las páginas", []],
    ["Cambia el enlace que lleva a contacto.html", []],
    ["Cambia el contenido principal", []]
  ];
  for (const [text, expected] of CASES) assert.deepEqual(namedPages(text, PAGES), expected, text);
  console.log(`✓ namedPages en ${CASES.length} solicitudes`);
}

main().catch(error => { console.error(error); process.exit(1); });
