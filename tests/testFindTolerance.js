// Find tolerante a espacios, pista del fragmento real, rutas de imágenes subidas y regla de CSS en el prompt (funciones puras).
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueban funciones puras
const { validateChanges, editOnlyIssues, fixUploadPaths, EDIT_ONLY_RULE } = require("../agente/server");

const page = `<!DOCTYPE html>
<html>
<body>
<nav><a href="index.html">Inicio</a> <a href="blog/post.html">Blog</a></nav>
<h1>Bienvenidos a <span>Mi Empresa</span></h1>
<p>Hola <b>uno</b></p>
<p>Hola <b>uno</b ></p>
<img src="img/a.png" alt="Foto">
</body>
</html>
`;
const site = { "index.html": page };
const edit = (find, replace) => validateChanges({ changes: [{ file: "index.html", edits: [{ find, replace }] }] }, site);

// (a) <span > calza con <span> y el resto queda byte a byte igual.
const [changed] = edit("<h1>Bienvenidos a <span >Mi Empresa</span></h1>", "<h1>Bienvenidos a <span>Tu Empresa</span></h1>");
assert.equal(changed.content, page.replace("Mi Empresa", "Tu Empresa"));

// (b) Ignorando espacios hay dos coincidencias: no se aplica.
assert.throws(() => edit("<p>Hola <b >uno</b></p>", "<p>Chau</p>"), /aparece más de una vez/);
// Los espacios de los bordes del find no se comen el salto de línea ni la sangría vecinos.
const [indented] = edit("    <img src=\"img/a.png\"  alt=\"Foto\">\n  ", "    <img src=\"img/a.png\" alt=\"Retrato\">\n  ");
assert.equal(indented.content, page.replace(`alt="Foto"`, `alt="Retrato"`));

// (c) Find inexistente: el error muestra la línea real más parecida.
assert.throws(() => edit(`<a href="../blog/post.html">Blog</a>`, `<a href="blog/post.html">Noticias</a>`),
  error => error.message.includes(`lo más parecido en el archivo es: ${JSON.stringify(`<nav><a href="index.html">Inicio</a> <a href="blog/post.html">Blog</a></nav>`)}`));

// (d) Imagen subida con prefijo equivocado: se corrige y pasa la validación; otra ruta inventada se sigue rechazando.
const upload = "assets/uploads/0123456789abcdef.png";
const [fixed] = fixUploadPaths([{ file: "index.html", content: page.replace("img/a.png", `../${upload}`),
  edits: [{ find: `src="img/a.png"`, replace: `src="../${upload}"` }] }], [upload]);
assert.equal(fixed.content, page.replace("img/a.png", upload));
assert.equal(fixed.edits[0].replace, `src="${upload}"`);
assert.deepEqual(editOnlyIssues(site, [fixed], [upload]), []);
const [other] = fixUploadPaths([{ file: "index.html", content: page.replace("img/a.png", "../img/otra.png") }], [upload]);
assert.equal(other.content, page.replace("img/a.png", "../img/otra.png"));
assert.ok(editOnlyIssues(site, [other], [upload]).some(issue => issue.includes("../img/otra.png")));

// (e) El editor pide cambiar la regla CSS en vez de agregar style.
assert.ok(EDIT_ONLY_RULE.includes("para márgenes y tamaños cambia el valor en la regla CSS existente que aplica al elemento (main { margin: 20px; } -> main { margin: 40px; }); nunca agregues un style nuevo para márgenes o tamaños"));

console.log("PASS: find tolerante, pista del fragmento real, rutas de imágenes subidas y regla de CSS");
