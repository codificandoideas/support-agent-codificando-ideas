// "Solo editar, no crear" y validación de imágenes subidas.
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueban funciones puras
const { editOnlyIssues, parseImage, parseImages, collectSiteFiles, propagateShared } = require("../agente/server");
const { chatOllama } = require("../agente/changeVerifier");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const original = {
  "index.html": `<!DOCTYPE html>
<html lang="es">
<head><title>Inicio</title><meta name="description" content="Empresa"><meta charset="utf-8"><style>h1 { color: navy; }</style></head>
<body>
  <h1 class="titulo">Hola</h1>
  <a href="tel:+5210000000" class="boton">Llamar</a>
  <a href="javascript:void(0)">Menú</a>
  <input type="email" placeholder="Tu correo">
  <picture><source srcset="img/logo.webp"><img src="img/logo.png" alt="Logo pie"></picture>
  <img src="img/logo.png" alt="Logo">
  <img src="img/equipo.jpg" alt="Equipo" />
  <script src="js/main.js"></script>
</body>
</html>`,
  "css/styles.css": "h1 { color: navy; }"
};

const edit = (from, to) => [{ file: "index.html", content: original["index.html"].replace(from, to) }];
const ok = (changes, image) => assert.deepEqual(editOnlyIssues(original, changes, image), []);
const rejected = (changes, image) => assert.ok(editOnlyIssues(original, changes, image).length > 0);

// Permitido
ok(edit("Hola", "Bienvenidos a Codificando Ideas"));
ok(edit("<title>Inicio</title>", "<title>Nuevo título</title>"));
ok(edit('alt="Logo"', 'alt="Logotipo de la empresa"'));
ok(edit('<img src="img/logo.png" alt="Logo">', '<img src="img/equipo.jpg" alt="Logo">'));
ok(edit('<img src="img/logo.png" alt="Logo">', '<img src="assets/uploads/abc.png" alt="Logo">'), ["assets/uploads/abc.png"]);
ok(edit('<img src="img/equipo.jpg" alt="Equipo" />', '<img   src="img/equipo.jpg"\n   alt="Equipo">'));
ok(edit("tel:+5210000000", "https://wa.me/5210000000"));
ok(edit("tel:+5210000000", "mailto:hola@empresa.mx"));
ok(edit("tel:+5210000000", "servicios.html#precios"));
ok(edit("Menú", "Navegación")); // el href javascript: que ya existía no bloquea otras ediciones
ok(edit("Tu correo", "Escribe tu correo"));
ok(edit('<h1 class="titulo">', '<h1 class="titulo" title="Saludo">'));
ok(edit('content="Empresa"', 'content="Diseño web en Guadalajara"'));
ok(edit('srcset="img/logo.webp"', 'srcset="img/logo.png"'));
console.log("✓ Se permiten textos, imágenes, enlaces, title/placeholder/aria-label y metadatos de texto.");

// Rechazado
rejected(edit("Hola", "Hola <strong>mundo</strong>"));
rejected(edit("Hola", "Hola<script>alert(1)</script>"));
rejected(edit('class="titulo"', 'class="otro"'));
rejected(edit('<h1 class="titulo">Hola</h1>', ""));
rejected(edit('src="img/logo.png"', 'src="https://evil.example/x.png"'));
rejected(edit('alt="Logo"', 'alt="Logo" srcset="https://evil.example/x.png 2x"'));
rejected(edit('alt="Logo"', 'alt="Logo" srcset="img/equipo.jpg 1x, https://evil.example/x.png 2x"'));
ok(edit('alt="Logo"', 'alt="Logo" srcset="img/equipo.jpg 1x, img/logo.png 2x"'));
rejected(edit('<img src="img/logo.png" alt="Logo">', '<img src="assets/uploads/otra.png" alt="Logo">'), ["assets/uploads/abc.png"]);
rejected(edit('<img src="img/logo.png" alt="Logo">', '<img src="img/logo.png" alt="Logo" onerror="alert(1)">'));
rejected([{ file: "css/styles.css", content: "h1 { color: navy; margin: 0; }" }]); // un margen solo cambia de valor: no se agrega
rejected([{ file: "css/styles.css", content: "h1 { color: navy; display: none; }" }]);
rejected(edit("tel:+5210000000", "javascript:alert(1)"));
rejected(edit("tel:+5210000000", "&#106;avascript:alert(1)"));
rejected(edit("tel:+5210000000", "data:text/html,<script>alert(1)</script>"));
rejected(edit('class="boton"', 'class="otro"'));
rejected(edit('content="Empresa"', 'content="Empresa" http-equiv="refresh"'));
rejected(edit('<meta charset="utf-8">', '<meta charset="latin1">'));
rejected(edit('srcset="img/logo.webp"', 'srcset="https://evil.example/x.webp"'));
rejected(edit("h1 { color: navy; }</style>", 'h1 { color: navy; } a[title="x"] {}</style>'));
console.log("✓ Se rechazan etiquetas o atributos nuevos, CSS/JS e imágenes ajenas.");

// Colores, mapas/videos y bloques repetidos
const blocks = {
  "index.html": `<html><head><style>:root { --marca: #123456; } .card { color: #333; padding: 1rem; }</style></head><body>
<ul class="servicios">
  <li class="card"><h3>Diseño</h3><img src="img/a.png" alt="A"></li>
  <li class="card"><h3>Desarrollo</h3><img src="img/b.png" alt="B"></li>
</ul>
<section id="mapa"><iframe src="https://www.google.com/maps/embed?pb=viejo" width="600"></iframe></section>
<p style="color: red">Aviso</p>
</body></html>`,
  "css/styles.css": ".hero { background-color: white; border-color: #ccc; padding: 2rem; }"
};
const blockEdit = (from, to, file = "index.html") => [{ file, content: blocks[file].replace(from, to) }];
const blockOk = changes => assert.deepEqual(editOnlyIssues(blocks, changes), []);
const blockRejected = changes => assert.ok(editOnlyIssues(blocks, changes).length > 0);
const card = '<li class="card"><h3>Desarrollo</h3><img src="img/b.png" alt="B"></li>';

blockOk(blockEdit("background-color: white", "background-color: #fafafa", "css/styles.css"));
blockOk(blockEdit("border-color: #ccc", "border-color: rgb(0, 0, 0)", "css/styles.css"));
blockOk(blockEdit("--marca: #123456", "--marca: hsl(200, 50%, 40%)"));
blockOk(blockEdit("color: #333", "color: navy"));
blockOk(blockEdit('style="color: red"', 'style="color: green"'));
blockOk(blockEdit("pb=viejo", "pb=nuevo"));
blockOk(blockEdit("https://www.google.com/maps/embed?pb=viejo", "https://www.youtube.com/embed/abc123"));
blockOk(blockEdit(card, card + "\n  " + card.replace("Desarrollo", "Hosting").replace("img/b.png", "img/a.png")));
blockOk(blockEdit('  <li class="card"><h3>Diseño</h3><img src="img/a.png" alt="A"></li>\n', ""));
console.log("✓ Se permiten colores y fondos, mapas/videos y repetir o quitar bloques iguales.");

blockRejected(blockEdit("padding: 2rem", "padding: 2rem; position: absolute", "css/styles.css"));
blockRejected(blockEdit(".hero {", ".hero, body {", "css/styles.css"));
blockRejected(blockEdit("--marca: #123456", "--marca: 50px"));
blockRejected(blockEdit("color: #333", "color: url(https://evil.example/x.png)"));
blockRejected(blockEdit('style="color: red"', 'style="color: red; position: fixed"'));
blockRejected(blockEdit("https://www.google.com/maps/embed?pb=viejo", "https://evil.example/"));
blockRejected(blockEdit(card, card + '<li class="card"><h3>X</h3></li>')); // la copia no es idéntica en etiquetas
blockRejected(blockEdit(card, card + '<li class="card destacada"><h3>X</h3><img src="img/b.png" alt="B"></li>'));
blockRejected(blockEdit('<section id="mapa">', '<section id="mapa"></section><section id="mapa">'));
blockRejected(blockEdit('<ul class="servicios">', '<ul class="servicios"><li class="card"><h3>X</h3><img src="https://evil.example/x.png" alt="X"></li>'));
console.log("✓ Se rechazan otras propiedades CSS, iframes ajenos, bloques distintos e id repetidos.");

// Imágenes en todos sus lugares
const site = {
  "index.html": `<html><head>
<link rel="icon" href="img/favicon.png"><link rel="stylesheet" href="css/styles.css">
<meta property="og:image" content="https://cliente.mx/img/og.jpg">
<style>.hero { background: url('img/hero.jpg') center; }</style></head><body>
<div class="banner" style="background-image: url(img/banner.jpg); color: red">x</div>
<picture><source media="(max-width: 600px)" srcset="img/movil.webp"><source srcset="img/foto.webp 1x, img/foto@2x.webp 2x"><img src="img/foto.jpg" width="800" height="600" alt="Foto"></picture>
<img src="img/logo.png" srcset="img/logo@2x.png 2x" alt="Logo">
<img data-src="img/lazy.jpg" class="lazy" alt="Lazy">
<video poster="img/poster.jpg" src="video/intro.mp4"></video>
<input type="image" src="img/enviar.png" alt="Enviar">
</body></html>`,
  "css/styles.css": "body { background: url(\"../img/fondo.jpg\") no-repeat; color: navy; }",
  "js/main.js": "console.log(1)"
};
const UP = "assets/uploads/abc.png";
const siteEdit = (file, ...pairs) => [{ file, content: pairs.reduce((text, [from, to]) => text.replace(from, to), site[file]) }];
const siteOk = changes => assert.deepEqual(editOnlyIssues(site, changes, [UP, "assets/uploads/def.webp"]), []);
const siteRejected = changes => assert.ok(editOnlyIssues(site, changes, [UP]).length > 0);

siteOk(siteEdit("index.html", ['href="img/favicon.png"', `href="${UP}"`]));
siteOk(siteEdit("index.html", ["https://cliente.mx/img/og.jpg", `https://cliente.mx/${UP}`]));
siteOk(siteEdit("index.html", ["url('img/hero.jpg')", `url('${UP}')`]));
siteOk(siteEdit("index.html", ["url(img/banner.jpg)", `url(${UP})`]));
siteRejected(siteEdit("index.html", ["url(img/banner.jpg)", `url(/${UP})`])); // abierta como archivo, "/" es la raíz del disco
siteOk(siteEdit("index.html", ['data-src="img/lazy.jpg"', `data-src="${UP}"`]));
siteOk(siteEdit("index.html", ['poster="img/poster.jpg"', `poster="${UP}"`]));
siteOk(siteEdit("index.html", ['src="img/enviar.png"', `src="${UP}"`]));
siteOk(siteEdit("css/styles.css", ['"../img/fondo.jpg"', `"../${UP}"`]));
siteOk(siteEdit("index.html", // <picture> completo, con width/height ajustados a la nueva proporción
  ['srcset="img/movil.webp"', 'srcset="assets/uploads/def.webp"'],
  ['srcset="img/foto.webp 1x, img/foto@2x.webp 2x"', 'srcset="assets/uploads/def.webp"'],
  ['src="img/foto.jpg" width="800" height="600"', `src="${UP}" width="800" height="800"`]));
siteOk(siteEdit("index.html", ['srcset="img/movil.webp"', 'srcset="assets/uploads/def.webp"'])); // solo la versión móvil
siteOk([...siteEdit("index.html", ['href="img/favicon.png"', `href="${UP}"`]), ...siteEdit("css/styles.css", ["fondo.jpg", "hero.jpg"])]);
console.log("✓ Se reemplazan imágenes en src/srcset/<picture>, favicon, og:image, CSS, style, lazy-load, poster e input.");

siteRejected(siteEdit("index.html", ['src="img/foto.jpg"', `src="${UP}"`])); // <source> sigue mostrando la foto vieja
siteOk(siteEdit("index.html", // <source media> es otra foto (versión móvil): puede quedar distinta
  ['srcset="img/foto.webp 1x, img/foto@2x.webp 2x"', 'srcset="assets/uploads/def.webp"'], ['src="img/foto.jpg"', `src="${UP}"`]));
siteRejected(siteEdit("index.html", ['src="img/logo.png"', `src="${UP}"`])); // srcset 2x sigue con el logo viejo
siteOk(siteEdit("css/styles.css", ["color: navy", "color: red"])); // los colores ya son editables
siteRejected(siteEdit("css/styles.css", ["color: navy", "color: navy; margin: 0"]));
siteRejected(siteEdit("css/styles.css", ["color: navy", "color: navy; float: left"]));
siteRejected(siteEdit("css/styles.css", ['"../img/fondo.jpg"', `"${UP}"`])); // ruta relativa mal: css/assets/...
siteRejected(siteEdit("css/styles.css", ['"../img/fondo.jpg"', '"https://evil.example/x.png"']));
siteRejected(siteEdit("index.html", ["url(img/banner.jpg)", "url(img/banner.jpg) ; position: fixed"]));
siteRejected(siteEdit("index.html", ["url('img/hero.jpg')", `url('a\" onerror=alert(1) x=\"')`]));
siteRejected(siteEdit("index.html", ["url(img/banner.jpg)", "url(javascript:alert(1))"]));
siteRejected(siteEdit("index.html", ["https://cliente.mx/img/og.jpg", "https://evil.example/img/og.jpg"]));
siteRejected(siteEdit("index.html", ['width="800"', 'width="800" onload="alert(1)"']));
siteRejected(siteEdit("index.html", ['href="css/styles.css"', `href="${UP}"`])); // solo el href de rel=icon
siteRejected(siteEdit("js/main.js", ["1", "2"]));
console.log("✓ Se rechazan versiones viejas en <picture>/srcset, CSS fuera de url(), rutas mal resueltas e inyecciones.");

// Ronda 1: casos reales de "Solo editar" (rechazos falsos y aceptaciones peligrosas).
const page = html => ({ "index.html": html });
const issues = (files, file, from, to, uploads = []) => editOnlyIssues(files, [{ file, content: files[file].replace(from, to) }], uploads);
const pass = (...args) => assert.deepEqual(issues(...args), [], JSON.stringify(args.slice(2)));
const fail = (...args) => assert.ok(issues(...args).length > 0, JSON.stringify(args.slice(2)));
const UPLOAD = ["assets/uploads/abc.png"];

// Atributos escondidos dentro de valores: el ">" entre comillas no cierra la etiqueta y el nombre debe ser exacto.
const enlace = page('<a href="/" title="x">Inicio</a><p class="a b">Hola</p><a class="btn" href="/">Hola</a><meta name="description" content="x">');
fail(enlace, "index.html", '<a href="/" title="x">', '<a href="/" title=">" onclick="alert(1)">');
fail(enlace, "index.html", '<p class="a b">', '<p class="a title=" onclick=alert(1) x=" b">');
fail(enlace, "index.html", '<a class="btn" href="/">', '<a class="btn" href="/ title=" onclick="alert(1)">');
fail(enlace, "index.html", '<meta name="description" content="x">', '<meta name="description" content="0;url=https://evil.com/?a title=" http-equiv="refresh">');
fail(enlace, "index.html", '<a href="/" title="x">', '<a href="/" title="x"/onclick="alert(1)">');
pass(enlace, "index.html", "Hola</p>", "Niños <12 años</p>");
pass(enlace, "index.html", '<p class="a b">Hola</p>', "<P CLASS='a b'>Adiós</P>"); // el modelo normaliza mayúsculas y comillas

// CSS: espacios, ";" final y colores dentro de shorthands.
const css = { "css/s.css": ".a{color:red}\n.btn { border: 1px solid #e63946; box-shadow: 0 0 2px rgba(0,0,0,.5); padding: 1rem; }\n" };
pass(css, "css/s.css", ".a{color:red}\n", ".a {\n    color: blue;\n}\n");
pass(css, "css/s.css", "#e63946", "#1d4ed8");
pass(css, "css/s.css", "rgba(0,0,0,.5)", "rgb(29, 78, 216)");
pass(css, "css/s.css", "padding: 1rem", "padding: 0");
fail(css, "css/s.css", "padding: 1rem", "padding: 1rem; display: grid");
fail(css, "css/s.css", ".a{color:red}\n", ".a{color:rgb(0,0,0}\n"); // paréntesis sin cerrar se traga la regla siguiente
fail(css, "css/s.css", ".a{color:red}", ".a .b{color:red}");
const fuentes = { "css/s.css": "@import url(base.css); @font-face { font-family: x; src: url(f.woff2); } .h{background:url(\"../img/mi foto.jpg\")}" };
fail(fuentes, "css/s.css", "url(base.css)", "url(../img/mi foto.jpg)");
fail(fuentes, "css/s.css", "url(f.woff2)", 'url("../img/mi foto.jpg")');
pass(fuentes, "css/s.css", '"../img/mi foto.jpg"', '"../assets/uploads/abc.png"', UPLOAD);
const imageSet = { "css/s.css": '.h{background-image:image-set("../img/a.png" 1x, "../img/a@2x.png" 2x)}' };
pass(imageSet, "css/s.css", '"../img/a.png" 1x', '"../assets/uploads/abc.png" 1x', UPLOAD);
fail(imageSet, "css/s.css", '"../img/a.png" 1x', '"https://evil.example/x.png" 1x');

// Variables CSS: solo las que ya tenían un color.
const vars = page('<style>:root{--display: flex; --bs-primary-rgb: 13, 110, 253; --primary: 222.2 84% 4.9%; --grad: linear-gradient(#fff, #000); --marca: navy}</style><div style="background:#fff">a</div><p style="--gap: 2rem">b</p>');
fail(vars, "index.html", "--display: flex", "--display: none");
fail(vars, "index.html", "--marca: navy", "--marca: none");
pass(vars, "index.html", "13, 110, 253", "29, 78, 216");
pass(vars, "index.html", "222.2 84% 4.9%", "210 40% 50%");
pass(vars, "index.html", "linear-gradient(#fff, #000)", "linear-gradient(#eee, #111)");
pass(vars, "index.html", "--marca: navy", "--marca: crimson");
pass(vars, "index.html", '<div style="background:#fff">a</div>', '<div style="background:#fff">a</div><div style="background:#000">c</div>'); // --gap queda desplazado, sin cambiar

// SVG, cierres implícitos, comentarios y <br>.
const lista = page('<ul><li>a</li></ul><svg><path fill="#000" d="M0"/><circle r="1"/></svg>');
pass(lista, "index.html", "<li>a</li>", "<li>a</li><li>b</li>");
pass(lista, "index.html", 'fill="#000"', 'fill="#1d4ed8"');
fail(lista, "index.html", 'd="M0"', 'd="M1"');
const implicitos = page("<ul><li>a<li>b</ul><p>suelto<div><p>x</p></div>");
pass(implicitos, "index.html", "<li>b", "<li>b<li>c");
const tarjetas = page('<div class="row">\n<!-- Servicio 1 --><div class="card" data-aos-delay="100"><h3>A</h3></div>\n<!-- Servicio 2 --><div class="card" data-aos-delay="200"><h3>B</h3></div></div>');
pass(tarjetas, "index.html", "<h3>B</h3></div>", '<h3>B</h3></div>\n<!-- Servicio 3 --><div class="card" data-aos-delay="300"><h3>C</h3></div>');
const faq = page('<div class="accordion" id="faq"><div class="item"><button data-bs-target="#q1" aria-controls="q1">¿A?</button><div id="q1" class="collapse" data-bs-parent="#faq">a</div></div>\n<div class="item"><button data-bs-target="#q2" aria-controls="q2">¿B?</button><div id="q2" class="collapse" data-bs-parent="#faq">b</div></div></div>');
pass(faq, "index.html", "b</div></div></div>", 'b</div></div>\n<div class="item"><button data-bs-target="#q3" aria-controls="q3">¿C?</button><div id="q3" class="collapse" data-bs-parent="#faq">c</div></div></div>');
fail(faq, "index.html", 'id="q2"', 'id="q1"'); // id repetido
fail(faq, "index.html", 'id="faq"', 'id="otro"'); // renombrar un id existente
const direccion = page("<p>Calle 1 CDMX</p>");
pass(direccion, "index.html", "Calle 1 CDMX", "Calle 1<br>CDMX");
fail(direccion, "index.html", "Calle 1 CDMX", 'Calle 1<br class="x">CDMX');

// Elementos únicos no se repiten aunque queden iguales.
const unico = page('<main><p>x</p></main><script src="js/app.js"></script><iframe src="https://www.youtube.com/embed/a"></iframe>');
fail(unico, "index.html", '<script src="js/app.js"></script>', '<script src="js/app.js"></script><script src="js/app.js"></script>');
fail(unico, "index.html", "<main><p>x</p></main>", "<main><p>x</p></main><main><p>x</p></main>");
fail(unico, "index.html", "</iframe>", '</iframe><iframe src="https://www.youtube.com/embed/a"></iframe>');

// Atributos editables: vaciar, no quitar.
const attrs = page('<img src="img/a.png" alt="x"><a class="btn">x</a><a href="/" class="l">y</a><img src="img/b.png" alt="Banner" width="1200" height="400" class="hero">');
fail(attrs, "index.html", '<img src="img/a.png" alt="x">', '<img src="img/a.png">');
pass(attrs, "index.html", '<a class="btn">', '<a class="btn" href="https://wa.me/5215555555555">'); // botón sin enlace que lo recibe
fail(attrs, "index.html", '<a class="btn">', '<a class="btn" href="javascript:alert(1)">');
fail(attrs, "index.html", 'height="400" class="hero"', 'class="hero"');
pass(attrs, "index.html", 'href="/" class="l"', 'href="/" class="l" target="_blank" rel="noopener noreferrer"');
fail(attrs, "index.html", 'href="/" class="l"', 'href="/" class="l" target="evil"');
pass(attrs, "index.html", 'href="/"', 'href="sms:+5215555555555"');

// Agregar una imagen nueva: <img src alt>, con alt y nada más.
const texto = page('<section><p>Hola</p><img src="img/a.png" alt="A"><img src="img/a.png" alt="A"></section>');
pass(texto, "index.html", "</p>", '</p><img src="assets/uploads/abc.png" alt="Equipo">', UPLOAD);
fail(texto, "index.html", "</p>", '</p><img src="assets/uploads/abc.png">', UPLOAD);
fail(texto, "index.html", "</p>", '</p><img src="assets/uploads/abc.png" alt="E" onerror="alert(1)">', UPLOAD);
fail(texto, "index.html", "</p>", '</p><img src="assets/uploads/abc.png" alt="E" class="nueva">', UPLOAD);
fail(texto, "index.html", "</p>", '</p><img src="https://evil.example/x.png" alt="E">');
fail(texto, "index.html", '<img src="img/a.png" alt="A"></section>', '<img src="img/a.png" alt="A"><img src="img/a.png"></section>'); // repetida sin alt

// Foto nueva en una <img> sin medidas: gemma agrega width/height. Agregarlas vale; quitar o mover las que había, no.
const foto = '<img src="img/a.png" alt="A">', subida = 'src="assets/uploads/abc.png" alt="A';
const sinMedidas = page(`<section>${foto}<p>x</p><img src="img/b.png" alt="B" width="90" height="60"></section>`);
pass(sinMedidas, "index.html", foto, `<img ${subida} &quot;1&quot;" width="800" height="600">`, UPLOAD);
pass(sinMedidas, "index.html", foto, `<img width="800" ${subida}">`, UPLOAD);
for (const extra of ['width="0"', 'width="-5"', 'width="800" onload="alert(1)"', 'onclick="a width=1"', 'style="width:0"', 'width="800" width="700"']) {
  fail(sinMedidas, "index.html", foto, `<img ${subida}" ${extra}>`, UPLOAD);
}
fail(sinMedidas, "index.html", ' width="90" height="60"', "");
fail(sinMedidas, "index.html", `${foto}<p>x</p><img src="img/b.png" alt="B" width="90" height="60">`, '<img src="img/a.png" alt="A" width="90" height="60"><p>x</p><img src="img/b.png" alt="B">');
// También en una tarjeta repetida, donde las posiciones no calzan.
const conFotos = page('<ul><li><img src="img/a.png" alt="A"></li></ul>');
pass(conFotos, "index.html", "</ul>", `<li><img ${subida}" width="800" height="600"></li></ul>`, UPLOAD);
fail(conFotos, "index.html", "</ul>", `<li><img ${subida}" width="0"></li></ul>`, UPLOAD);

// Un comentario sin cerrar dentro de un color o medida esconde el resto de la hoja.
const conResto = { ...original, "css/s.css": ".a{color:red;margin:0}.b{display:flex}" };
fail(conResto, "css/s.css", "color:red", "color:green/*");
fail(conResto, "css/s.css", "margin:0", "margin:4px/*");
pass(conResto, "css/s.css", "color:red", "color:green/* marca */");

// Un comentario HTML sin cerrar esconde el resto de la página; uno que el sitio ya tenía no estorba.
const conTitulo = page("<h1>Hola</h1><p>x</p>");
fail(conTitulo, "index.html", "Hola", "Hola <!-- nota>");
pass(conTitulo, "index.html", "Hola", "Hola <!-- nota --><!---->");
pass(page("<h1>Hola</h1><p>x</p><!-- viejo>"), "index.html", "Hola", "Adiós");

// Un @font-face o @import comentado no esconde la url() de otro dominio.
for (const trampa of ["/*@font-face{*/", "/*@import*/"]) {
  fail({ ...original, "css/s.css": "h1{color:red}p{margin:0}" }, "css/s.css", "h1{color:red}", `${trampa}h1{color:red;background:url(https://ejemplo.invalid/t.png)}`);
}

// Dentro de un url() sin comillas "/*" es parte de la ruta, no un comentario: no esconde la imagen que sigue.
for (const url of ["url(../img/logo.png?/*)", "url(../img/logo.png/*)", "URL( ../img/a\\)/*)", "url(../img/a b/*)"]) {
  const css = "h1{background:url(../img/logo.png)}";
  const issues = editOnlyIssues({ ...original, "css/s.css": css }, [{ file: "css/s.css", content: css.replace("url(../img/logo.png)", () => `${url},url(https://ejemplo.invalid/t.png?*/)`) }]);
  assert.ok(issues.some(issue => issue.includes("ejemplo.invalid")), `${url}: ${JSON.stringify(issues)}`);
}
pass({ ...original, "css/s.css": "h1{color:red;background:url(../img/logo.png)}" }, "css/s.css", "color:red", "color:blue/* url(viejo.png) */");

// Bootstrap 3 inserta como HTML un data-target con "<".
const conModal = page('<button data-target="#m">x</button><div id="m"></div>');
fail(conModal, "index.html", '"#m"', '"<img src=x onerror=alert(1)>"');
fail(conModal, "index.html", '"#m"', '"&lt;img src=x onerror=alert(1)>"');
pass(conModal, "index.html", '"#m"', '".m"');
// También por el href y el title; un title viejo con "<" no bloquea otros cambios.
const conTip = page('<a href="#m" title="Ver">x</a><i title="a < b">y</i>');
for (const malo of ["<img src=x onerror=alert(1)>", "&lt;img src=x onerror=alert(1)>", "index.html?<img src=x onerror=alert(1)>"]) {
  fail(conTip, "index.html", '"#m"', `"${malo}"`);
  fail(conTip, "index.html", '"Ver"', `"${malo}"`);
}
pass(conTip, "index.html", '"Ver"', '"Ver más"');
pass(conTip, "index.html", '>y<', '>z<');
// Un "<" que no abre una etiqueta es texto: se puede poner, cambiar y quitar.
pass(conTip, "index.html", '"a < b"', '"a y b"');
pass(conTip, "index.html", '"Ver"', '"Talla &lt; 40"');
for (const malo of ["</a", "<!-- ", "&lt;?x", "a < b <svg onload=alert(1)>"]) fail(conTip, "index.html", '"Ver"', `"${malo}"`);

// <picture>: <source media> es otra foto; <source> sin media y srcset sí van con el src.
const pic = page('<picture><source media="(max-width:600px)" srcset="img/movil.webp"><img src="img/foto.jpg" alt="F"></picture><picture><source type="image/webp" srcset="img/p.webp"><img src="img/p.jpg" alt="P"></picture>');
pass(pic, "index.html", 'src="img/foto.jpg"', 'src="assets/uploads/abc.png"', UPLOAD);
fail(pic, "index.html", 'src="img/p.jpg"', 'src="assets/uploads/abc.png"', UPLOAD);
// Lazy-load y lightbox: data-srcset y el enlace grande van con la imagen.
const lazy = page('<img src="img/blank.gif" data-src="img/a.jpg" data-srcset="img/a.jpg 1x, img/a2.jpg 2x" class="lazyload" alt="A"><a href="img/big.jpg" class="lb"><img src="img/thumb.jpg" alt="T"></a><div class="hero" data-bg="img/h.jpg"></div>');
fail(lazy, "index.html", 'data-src="img/a.jpg"', 'data-src="assets/uploads/abc.png"', UPLOAD);
fail(lazy, "index.html", 'src="img/thumb.jpg"', 'src="assets/uploads/abc.png"', UPLOAD);
pass(lazy, "index.html", '<a href="img/big.jpg" class="lb"><img src="img/thumb.jpg"', '<a href="assets/uploads/abc.png" class="lb"><img src="assets/uploads/abc.png"', UPLOAD);
pass(lazy, "index.html", 'data-bg="img/h.jpg"', 'data-bg="assets/uploads/abc.png"', UPLOAD);
fail(lazy, "index.html", 'data-bg="img/h.jpg"', 'data-bg="https://evil.example/x.png"');
const video = page('<video controls><source src="v/a.mp4" type="video/mp4"></video>');
fail(video, "index.html", "v/a.mp4", "assets/uploads/abc.png", UPLOAD);

// Rutas de imagen dentro de JS (carruseles): solo esas rutas.
const js = { "index.html": "<p>x</p>", "js/main.js": 'const a = ["img/s1.jpg", "img/s2.jpg"]; const tel = "5551234";' };
pass(js, "js/main.js", "img/s1.jpg", "assets/uploads/abc.png", UPLOAD);
fail(js, "js/main.js", "img/s1.jpg", "https://evil.example/x.png");
fail(js, "js/main.js", '"img/s1.jpg"', '"img/s1.jpg", alert(1)');
fail(js, "js/main.js", "img/s1.jpg", "img/${alert(1)}.png");

// JSON-LD: textos sí, claves no.
const ld = page('<script type="application/ld+json">{"@type":"LocalBusiness","telephone":"555-1","name":"A"}</script><p>Tel 555-1</p>');
pass(ld, "index.html", /555-1/g, "555-2");
fail(ld, "index.html", '"name":"A"', '"name":"A","url":"x"');
fail(ld, "index.html", '"name":"A"}', '"name":"</script><script>alert(1)//"}');

// Mapas y videos.
const mapa = page('<iframe src="https://www.google.com/maps/embed?pb=1"></iframe>');
pass(mapa, "index.html", "https://www.google.com/maps/embed?pb=1", "https://youtube.com/embed/b");
pass(mapa, "index.html", "https://www.google.com/maps/embed?pb=1", "https://www.google.com/maps?q=Guadalajara&amp;output=embed");
fail(mapa, "index.html", "https://www.google.com/maps/embed?pb=1", "https://www.youtube.com/embed@evil.com/x");
fail(mapa, "index.html", "https://www.google.com/maps/embed?pb=1", "https://youtu.be/abc");

// Botones, opciones, metadatos, favicon, íconos de redes.
const varios = page('<head><meta property="og:site_name" content="A"><meta property="og:image" content="img/og.jpg"><meta property="og:image:width" content="1200"><meta name="theme-color" content="#123456"><link rel="icon" href="img/f.png"><link rel="preload" as="image" href="img/hero.jpg"></head><form><input type="submit" value="Enviar"><input type="hidden" name="x" value="1"><select><option value="a" label="A">A</option></select></form><ul class="redes"><li><a href="https://facebook.com/x"><i class="fa-brands fa-facebook"></i></a></li><li><a href="https://instagram.com/x"><i class="fa-brands fa-instagram"></i></a></li></ul>');
pass(varios, "index.html", 'content="A"', 'content="B"');
pass(varios, "index.html", 'content="1200"', 'content="800"');
fail(varios, "index.html", 'content="1200"', 'content="100%"');
pass(varios, "index.html", 'content="#123456"', 'content="#654321"');
pass(varios, "index.html", 'value="Enviar"', 'value="Mandar"');
fail(varios, "index.html", 'value="1"', 'value="2"');
pass(varios, "index.html", 'label="A"', 'label="B"');
fail(varios, "index.html", 'value="a"', 'value="b"');
pass(varios, "index.html", 'href="img/f.png"', 'href="assets/uploads/abc.png" type="image/png" sizes="32x32"', UPLOAD);
pass(varios, "index.html", 'href="img/hero.jpg"', 'href="assets/uploads/abc.png"', UPLOAD);
pass(varios, "index.html", "fa-facebook", "fa-tiktok");
pass(varios, "index.html", '<li><a href="https://instagram.com/x"><i class="fa-brands fa-instagram"></i></a></li>', "");
pass(varios, "index.html", "</ul>", '<li><a href="https://tiktok.com/@x"><i class="fa-brands fa-tiktok"></i></a></li></ul>');
fail(varios, "index.html", 'class="fa-brands fa-facebook"', 'class="fa-brands fa-facebook hidden"');
console.log("✓ Ronda 1: atributos escondidos, CSS reformateado, shorthands, SVG, bloques, <img> nueva, <picture media>, JS, JSON-LD y metadatos.");

// Ronda 2: el validador lee comentarios, comillas y entidades como el navegador.
const comentario = page("<html><body><p>a</p><!-- c --></body></html>");
fail(comentario, "index.html", "<!-- c -->", "<!--><img src=x onerror=alert(1)>-->");
fail(comentario, "index.html", "<!-- c -->", "<!-- a --!><img src=x onerror=alert(1)> -->");
fail(comentario, "index.html", "<!-- c -->", "<!---><img src=x onerror=alert(1)>-->");
pass(comentario, "index.html", "<!-- c -->", "<!-- otro comentario -->");
fail(comentario, "index.html", "</body>", '<img src=x onerror=alert(1) a=b"></body>'); // comilla suelta en un valor sin comillas
// En <noscript>, <iframe>, <textarea> o <title> el navegador no lee comentarios ni comillas: el cierre escondido ahí deja correr lo que sigue.
const crudo = page('<html><head><title>T</title><style>p { color: red; }</style></head><body><img src="img/a.png" alt="Foto"><textarea>t</textarea><iframe src="mapa.html">i</iframe><!-- <div class="viejo"><p>b</p></div> -->' +
  '<noscript><p>n</p><picture><img src="img/a.png" alt="A"></picture><style>p { color: red; }</style></noscript></body></html>');
const codigo = "<script>alert(1)</script>";
fail(crudo, "index.html", "t</textarea>", `<!-- </textarea>${codigo} --></textarea>`);
fail(crudo, "index.html", "T</title>", `T<!-- </title>${codigo} --></title>`);
fail(crudo, "index.html", "<p>n</p>", `<p>n</p><!-- </noscript>${codigo} -->`);
fail(crudo, "index.html", "i</iframe>", `<!-- </iframe>${codigo} --></iframe>`);
fail(crudo, "index.html", 'alt="A"', `alt="</noscript>${codigo}"`);
fail(crudo, "index.html", "<p>n</p>", `<p>n</p><img src="img/a.png" alt="</noscript>${codigo}">`);
fail(crudo, "index.html", '<img src="img/a.png" alt="A">', `<source srcset="img/a.png" sizes="</noscript>${codigo}"><img src="img/a.png" alt="A">`);
fail(crudo, "index.html", "</style></noscript>", `/* </noscript>${codigo} */</style></noscript>`);
// "</style x>" también cierra el bloque.
fail(crudo, "index.html", "</style></head>", "/* </style x><script>alert(1)</script x> */</style></head>");
// En un <svg>, <style> no es texto: las etiquetas de su CSS corren.
const svgStyle = page('<svg><style>.a { fill: red; }</style></svg><p>Hola</p><!-- <iframe src="mapa.html"></iframe> --><p>Fin</p>');
fail(svgStyle, "index.html", "</style>", `/* ${codigo} */</style>`);
fail(svgStyle, "index.html", "</style>", "/* <img src=x onerror=alert(1)> */</style>");
pass(svgStyle, "index.html", "red", "blue");
// El CSS entre <!-- y --> o en un CDATA se edita igual; sus marcas no se mueven ni entra código.
for (const [open, close] of [["<!--", "-->"], ["<![CDATA[", "]]>"], ["<!--/*--><![CDATA[/*><!--*/", "/*]]>*/-->"]]) {
  const css = `<style>${open}\n.a { fill: red; font-size: 12px; }\n/* <img src=x onerror=alert(1)> */\n${close}</style>`;
  for (const files of [page(`<html><head>${css}</head><body><p>Hola</p></body></html>`), page(`<svg>${css}</svg>`), page(`<noscript>${css}</noscript>`)]) {
    pass(files, "index.html", "red", "blue");
    pass(files, "index.html", "12px", "16px");
    fail(files, "index.html", "red; ", `red; /* ${close} */ `);
    fail(files, "index.html", "red; ", "red; /* --!> */ ");
    fail(files, "index.html", "red; ", `red; /* ${codigo} */ `);
    fail(files, "index.html", "red; ", `red; /* </noscript>${codigo} */ `);
    fail(files, "index.html", open, "");
  }
}
// @media (400px<width) no abre una etiqueta, salvo en un <svg>: ahí el CSS puede ser un atributo que corre.
for (const media of ["(400px<width)", "(400px<width<800px)", "(20em<inline-size)"]) {
  const css = `<style>@media ${media} { .a { fill: red; font-size: 12px; } }</style>`;
  const html = page(`<html><head>${css}</head><body><svg></svg></body></html>`);
  pass(html, "index.html", "red", "blue");
  pass(html, "index.html", "12px", "16px");
  fail(html, "index.html", "red; ", `red; /* ${codigo} */ `);
  fail(html, "index.html", "red; ", `red; /* </noscript>${codigo} */ `);
  fail(html, "index.html", media, "(1px<height)");
}
fail(page("<svg><style>@media (400px<width) { .a { fill: red; } }</style></svg>"), "index.html", "red; ", "red; /* onfocus=alert(1) tabindex=0 autofocus */ ");
// Tras un <p> el navegador ya no lee el CDATA: un ">" nuevo despertaría el <script> comentado que le sigue.
fail(page("<svg><style>/* <p>nota</p> */<![CDATA[ .a { fill: red; } /* <script>alert(1)</script> */ ]]></style></svg>"), "index.html", "red; ", "red; /* > */ ");
// Un mapa comentado que ya estaba se puede quitar; uno distinto no entra.
pass(svgStyle, "index.html", '<!-- <iframe src="mapa.html"></iframe> -->', "");
fail(svgStyle, "index.html", "mapa.html", "otro.html");
pass(crudo, "index.html", '<!-- <div class="viejo"><p>b</p></div> -->', "");
pass(crudo, "index.html", 'alt="A"', 'alt="Fachada"');
const entidades = page('<img src="img/a.png" srcset="img/a.png 1x" alt="A">');
fail(entidades, "index.html", "img/a.png 1x", "img/a.png?&#44;&#32;https://evil.example/x.png 2x");
fail(entidades, "index.html", "img/a.png 1x", "img/a.png?&comma; https://evil.example/x.png 2x");
pass(entidades, "index.html", 'alt="A"', 'alt="Logo &amp; marca"');
// Repetir un bloque que envuelve un <script> o un <form> los duplicaría.
const envoltorios = page('<div class="wrap"><script>console.log(1)</script><p>texto</p></div><section class="s"><form action="x"><input name="q"></form></section>');
fail(envoltorios, "index.html", "<p>texto</p></div>", '<p>texto</p></div><div class="wrap"><script>console.log(1)</script><p>texto</p></div>');
fail(envoltorios, "index.html", "</form></section>", '</form></section><section class="s"><form action="x"><input name="q"></form></section>');

// Carrusel Bootstrap: el indicador nuevo o quitado acompaña a su diapositiva.
const slides = (n, last = "img/2.jpg") => '<div id="car" class="carousel"><div class="carousel-inner">' + Array.from({ length: n }, (_, i) =>
  `<div class="carousel-item${i ? "" : " active"}"><img src="${i === 3 ? last : `img/${i}.jpg`}" class="d-block w-100" alt="s${i}"></div>`).join("") +
  '</div><div class="carousel-indicators">' + Array.from({ length: n }, (_, i) =>
  `<button type="button" data-bs-target="#car" data-bs-slide-to="${i}"${i ? "" : ' class="active" aria-current="true"'} aria-label="Slide ${i + 1}"></button>`).join("") +
  '</div><ol class="carousel-indicators">' + Array.from({ length: n }, (_, i) => `<li data-target="#car" data-slide-to="${i}"${i ? "" : ' class="active"'}></li>`).join("") + "</ol></div>";
pass(page(slides(3)), "index.html", slides(3), slides(4, "assets/uploads/abc.png"), UPLOAD);
pass(page(slides(3)), "index.html", slides(3), slides(2));

// Imágenes en <script> en línea, fondos lazy de plantillas, arreglos de JS e iframes lazy.
const inline = page('<script>const fotos = ["img/a.jpg", "img/b.jpg"];</script><div class="hero" data-setbg="img/h.jpg"></div><div data-background-image="img/h.jpg"></div><div data-image-src="img/h.jpg"></div><iframe data-src="https://www.youtube.com/embed/aaa" class="lazyload"></iframe>');
pass(inline, "index.html", "img/b.jpg", "assets/uploads/abc.png", UPLOAD);
fail(inline, "index.html", "img/b.jpg", "https://evil.example/x.png");
fail(inline, "index.html", '"img/b.jpg"];', '"img/b.jpg"]; alert(1);');
for (const attr of ["data-setbg", "data-background-image", "data-image-src"]) {
  pass(inline, "index.html", `${attr}="img/h.jpg"`, `${attr}="assets/uploads/abc.png"`, UPLOAD);
  fail(inline, "index.html", `${attr}="img/h.jpg"`, `${attr}="https://evil.example/x.png"`);
}
pass(inline, "index.html", "embed/aaa", "embed/bbb");
fail(inline, "index.html", "https://www.youtube.com/embed/aaa", "https://evil.example/");
const carrusel = { "index.html": "<p>x</p>", "js/main.js": 'const fotos = ["img/a.jpg?v=2", "img/b.jpg"];\nconst n = 1;' };
pass(carrusel, "js/main.js", '"img/b.jpg"]', '"img/b.jpg", "assets/uploads/abc.png"]', UPLOAD);
pass(carrusel, "js/main.js", '"img/a.jpg?v=2", ', "", UPLOAD);
pass(carrusel, "js/main.js", "img/a.jpg?v=2", "assets/uploads/abc.png", UPLOAD);
fail(carrusel, "js/main.js", '"img/b.jpg"]', '"img/b.jpg", alert(1)]');
fail(carrusel, "js/main.js", "img/a.jpg?v=2", "img/a.jpg?v=2);alert(1)//");

// <picture> con <source type="image/webp"> al subir un PNG; srcset con sizes.
const webpPic = page('<picture><source srcset="img/d.webp" type="image/webp"><img src="img/d.jpg" alt="D"></picture><img src="img/a-400.jpg" srcset="img/a-400.jpg 400w, img/a-800.jpg 800w" sizes="(max-width: 600px) 100vw, 50vw" alt="A">');
pass(webpPic, "index.html", '<source srcset="img/d.webp" type="image/webp"><img src="img/d.jpg"', '<source srcset="assets/uploads/abc.png" type="image/png"><img src="assets/uploads/abc.png"', UPLOAD);
pass(webpPic, "index.html", '<source srcset="img/d.webp" type="image/webp"><img src="img/d.jpg"', '<img src="assets/uploads/abc.png"', UPLOAD);
pass(webpPic, "index.html", 'src="img/a-400.jpg" srcset="img/a-400.jpg 400w, img/a-800.jpg 800w" sizes="(max-width: 600px) 100vw, 50vw"', 'src="assets/uploads/abc.png"', UPLOAD);
fail(webpPic, "index.html", '<source srcset="img/d.webp" type="image/webp">', '<source srcset="img/d.webp" type="image/webp" onerror="alert(1)">');
fail(webpPic, "index.html", '<source srcset="img/d.webp" type="image/webp">', '<source srcset="img/d.webp" type="video/mp4" src="v.mp4">');

// Colores: dar color a algo que lo heredaba, clases de Tailwind/Bootstrap y colores con nombre o var() en shorthands.
const heredado = { "css/s.css": "a:hover{text-decoration:underline}\n.b{border:1px solid var(--p);margin:var(--gap)}\n:root{--gap:2rem}", "index.html": '<p>x</p><div class="bg-blue-500 hover:bg-blue-600 p-4">y</div><a class="btn btn-primary">z</a>' };
pass(heredado, "css/s.css", "underline}", "underline;color:#f00}");
pass(heredado, "css/s.css", "{text-decoration:underline}", "{ text-decoration: underline; background-color: #fafafa; }");
fail(heredado, "css/s.css", "underline}", "underline;color:#f00;position:fixed}");
fail(heredado, "css/s.css", "underline}", "underline;color:url(https://evil.example/x)}");
fail(heredado, "css/s.css", ":root{--gap:2rem}", ":root{}"); // quitar una variable de maquetación
pass(heredado, "css/s.css", "var(--p)", "#e63946");
pass(heredado, "css/s.css", "solid var(--p)", "solid red");
pass(heredado, "css/s.css", "margin:var(--gap)", "margin:0"); // un margen es editable
fail(heredado, "css/s.css", "margin:var(--gap)", "margin:var(--gap);display:none");
pass(heredado, "index.html", "<p>", '<p style="color:#e63946">');
fail(heredado, "index.html", "<p>", '<p style="color:#e63946;display:none">');
pass(heredado, "index.html", "bg-blue-500 hover:bg-blue-600", "bg-red-500 hover:bg-red-600");
pass(heredado, "index.html", "btn-primary", "btn-danger");
pass(heredado, "index.html", "p-4", "p-8"); // espaciado de Tailwind
fail(heredado, "index.html", "p-4", "p-4 hidden");
fail(heredado, "index.html", "btn-primary", "btn-primary d-none");

// JSON-LD: listas de textos y números; action de formularios.
const negocio = page('<script type="application/ld+json">{"@type":"LocalBusiness","sameAs":["https://facebook.com/a","https://instagram.com/a"],"openingHours":"Mo-Fr 09:00-18:00","geo":{"@type":"GeoCoordinates","latitude":20.67,"longitude":-103.35}}</script><form action="https://formspree.io/f/abc" method="post"><button>Enviar</button></form>');
pass(negocio, "index.html", '"https://instagram.com/a"]', '"https://instagram.com/a","https://tiktok.com/@a"]');
pass(negocio, "index.html", '"Mo-Fr 09:00-18:00"', '["Mo-Fr 09:00-18:00","Sa 10:00-14:00"]');
pass(negocio, "index.html", '"latitude":20.67,"longitude":-103.35', '"latitude":19.43,"longitude":-99.13');
fail(negocio, "index.html", '"geo":{', '"geo":{"elevation":{"x":1},');
pass(negocio, "index.html", "https://formspree.io/f/abc", "https://formspree.io/f/xyz");
// mailto en el action: solo correos de un dominio que el sitio ya usaba (negocio no tiene ninguno).
fail(negocio, "index.html", "https://formspree.io/f/abc", "mailto:hola@empresa.mx");
fail(negocio, "index.html", "https://formspree.io/f/abc", "javascript:alert(1)");

// Destino de formularios: los datos de los visitantes no pueden irse a otro dominio.
const envio = page('<form action="https://formsubmit.co/a@b.com" method="POST"><input type="email" name="email"><button>Enviar</button></form>');
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "https://evil.example/recibir");
pass(envio, "index.html", "https://formsubmit.co/a@b.com", "https://formsubmit.co/c@d.com");
pass(envio, "index.html", "https://formsubmit.co/a@b.com", "contacto.php");
pass(envio, "index.html", "https://formsubmit.co/a@b.com", "/enviar");
pass(envio, "index.html", "https://formsubmit.co/a@b.com", "https://getform.io/f/abc");
pass(envio, "index.html", "https://formsubmit.co/a@b.com", "https://www.formspree.io/f/abc");
// Disfraces de otro dominio: protocolo relativo, barra invertida, usuario@, subdominio parecido, http a un dominio nuevo.
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "//evil.example/recibir");
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "/\\evil.example/recibir");
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "https://formsubmit.co@evil.example/a@b.com");
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "https://formsubmit.co.evil.example/a@b.com");
fail(envio, "index.html", "https://formsubmit.co/a@b.com", "http://evil.example/recibir");
// Dominio que el sitio ya usaba en un enlace: sí; mailto con todos los destinatarios conocidos: sí; uno ajeno en cc: no.
const conCorreo = page('<a href="https://cliente.mx/aviso">Aviso</a><a href="mailto:hola@cliente.mx">Correo</a><form action="https://formspree.io/f/abc" method="POST"><button>Enviar</button></form>');
pass(conCorreo, "index.html", "https://formspree.io/f/abc", "https://cliente.mx/contacto.php");
pass(conCorreo, "index.html", "https://formspree.io/f/abc", "mailto:ventas@cliente.mx");
fail(conCorreo, "index.html", "https://formspree.io/f/abc", "mailto:ventas@cliente.mx?cc=x@evil.example");
fail(conCorreo, "index.html", "https://formspree.io/f/abc", "mailto:x@evil.example,ventas@cliente.mx");

// Enlaces de bloques repetidos: un <a> nuevo no puede llevar a un dominio que el sitio no tenía.
const tarjetasEnlace = page('<nav><a href="https://cliente.mx/blog">Blog</a></nav><div class="cards"><div class="card"><h3>Uno</h3><a href="servicios.html">Ver</a></div></div>');
const copia = href => `</div><div class="card"><h3>Dos</h3><a href="${href}">Ver</a></div></div>`;
fail(tarjetasEnlace, "index.html", "</div></div>", copia("https://otro-dominio.example"));
fail(tarjetasEnlace, "index.html", "</div></div>", copia("//otro-dominio.example/x"));
pass(tarjetasEnlace, "index.html", "</div></div>", copia("precios.html"));
pass(tarjetasEnlace, "index.html", "</div></div>", copia("https://cliente.mx/precios"));
pass(tarjetasEnlace, "index.html", "</div></div>", copia("https://tiktok.com/@cliente"));
pass(tarjetasEnlace, "index.html", "</div></div>", copia("https://m.facebook.com/cliente"));
pass(tarjetasEnlace, "index.html", "</div></div>", copia("https://es.linkedin.com/in/cliente"));
fail(tarjetasEnlace, "index.html", "</div></div>", copia("https://tiktok.com.otro-dominio.example/x"));
// El dominio propio declarado en canonical/og:url cuenta como conocido (enlaces y formularios).
const propio = page('<head><link rel="canonical" href="https://www.cliente.com/"></head><form action="enviar.php"><input name="a"></form><div class="c"><a href="x.html">Ver</a></div>');
pass(propio, "index.html", 'action="enviar.php"', 'action="https://cliente.com/enviar.php"');
pass(propio, "index.html", "</div>", '</div><div class="c"><a href="https://cliente.com/y.html">Ver</a></div>');
// Cambiar el destino de un enlace existente sigue permitido; repetir y además cambiar el original no abre un enlace extra.
pass(tarjetasEnlace, "index.html", 'href="servicios.html"', 'href="https://otro-dominio.example"');
fail(tarjetasEnlace, "index.html", '<a href="servicios.html">Ver</a></div></div>', '<a href="https://otro-dominio.example">Ver</a></div>' + copia("https://otro2.example"));
console.log("✓ Solo editar: el action de un formulario y los enlaces de bloques repetidos no llevan a dominios nuevos.");
fail(negocio, "index.html", 'method="post"', 'method="get"');

// Repetir una tarjeta cuya <img> no tenía alt: la copia lleva alt; idéntica sin alt no.
const sinAlt = '<div class="card"><img src="img/s.png"><h3>Servicio</h3></div>';
const servicios = page("<section>" + sinAlt + sinAlt + "</section>");
pass(servicios, "index.html", "</section>", sinAlt.replace("<img", '<img alt="Nuevo servicio"') + "</section>");
fail(servicios, "index.html", "</section>", sinAlt + "</section>");

// La excepción de <img src alt> nueva no sirve para borrar o mover las que ya estaban, ni para meterla en <head>/<title>.
const galeria = page('<html><head><title>T</title></head><body><header><img src="img/logo.png" alt="Logo"></header><section><h2>Galeria</h2><p>Texto</p></section></body></html>');
fail(galeria, "index.html", '<img src="img/logo.png" alt="Logo">', "");
fail(galeria, "index.html", '<header><img src="img/logo.png" alt="Logo"></header><section><h2>Galeria</h2><p>Texto</p>', '<header></header><section><h2>Galeria</h2><p>Texto</p><img src="img/logo.png" alt="Logo"><img src="assets/uploads/abc.png" alt="Nueva">', UPLOAD);
fail(galeria, "index.html", "<title>T</title>", '<title>T</title><img src="img/logo.png" alt="x">');
fail(galeria, "index.html", "<title>T</title>", '<title>T<img src="img/logo.png" alt="x"></title>');
pass(galeria, "index.html", "<p>Texto</p>", '<p>Texto</p><img src="assets/uploads/abc.png" alt="Nueva">', UPLOAD);
pass(galeria, "index.html", "<h2>Galeria</h2>", '<img src="assets/uploads/abc.png" alt="Nueva"><h2>Galeria</h2>', UPLOAD);
console.log("✓ Ronda 2: comentarios, comillas y entidades como el navegador; carruseles, fondos lazy, <picture> webp, colores heredados y de clases, JSON-LD, form action, alt al repetir e <img> nueva solo insertada.");

// Ronda 3. Entidades con nombre de textos en español (Dreamweaver): la etiqueta se sigue entendiendo.
const acentos = page('<meta name="description" content="Peluquer&iacute;a en Madrid"><meta property="og:description" content="Cl&iacute;nica"><img src="img/a.jpg" alt="Caf&eacute;"><a title="Informaci&oacute;n" href="#">Llamar</a><p>x</p>');
pass(acentos, "index.html", "Peluquer&iacute;a en Madrid", "Peluquería en Sevilla");
pass(acentos, "index.html", 'content="Cl&iacute;nica"', 'content="Clínica dental"');
pass(acentos, "index.html", 'src="img/a.jpg"', `src="${UPLOAD[0]}"`, UPLOAD);
pass(acentos, "index.html", 'href="#"', 'href="tel:+34600000000"');
pass(acentos, "index.html", "<p>x</p>", `<p>x</p><img src="${UPLOAD[0]}" alt="Sal&oacute;n">`, UPLOAD);
fail(acentos, "index.html", 'href="#"', 'href="javascript&colon;alert(1)"');
fail(acentos, "index.html", 'href="#"', 'href="#" onclick="&eacute;"');
fail(acentos, "index.html", 'title="Informaci&oacute;n"', 'title="&constructor;" onclick="x"');
pass(acentos, "index.html", 'href="#"', 'href="https://www.facebook.com/negocio/?locale=es&tab=reviews"');

// Quitar la tarjeta del medio de WOW.js o con animation-delay/--i escalonado.
const wow = n => `<div class="col wow fadeInUp" data-wow-delay="0.${n}s"><h3>S${n}</h3></div>`;
pass(page(`<div class="row">${wow(1)}${wow(3)}${wow(5)}</div>`), "index.html", wow(3), "");
const delay = n => `<div class="card" style="animation-delay:${n}s; --i:${n}"><h3>S${n}</h3></div>`;
pass(page(`<div class="row">${delay(1)}${delay(2)}${delay(3)}</div>`), "index.html", delay(2), "");
fail(page(`<div class="row">${delay(1)}${delay(2)}</div>`), "index.html", "animation-delay:1s", "animation-delay:1s; display:none");

// Íconos de Font Awesome 5 (fas → fab) y Boxicons; colores oklch, Bootstrap 5.3 y comentarios en el CSS.
const iconos = page('<i class="fas fa-phone"></i><i class="bx bxl-twitter"></i><i class="fa fa-home nav-x"></i>');
pass(iconos, "index.html", "fas fa-phone", "fab fa-whatsapp");
pass(iconos, "index.html", "bx bxl-twitter", "bx bxl-tiktok");
fail(iconos, "index.html", "nav-x", "nav-y");
const moderno = { "css/s.css": ":root{--brand: oklch(0.6 0.2 25)} a{border:1px solid oklch(0.6 0.2 25)} b{color:#333 /* texto */} c{/* color: principal */ color:#333;} d{content:\"/*\"} e{margin:0} f{x:\"*/\"}" };
pass(moderno, "css/s.css", "oklch(0.6 0.2 25)}", "oklch(0.5 0.2 140)}");
pass(moderno, "css/s.css", "oklch(0.6 0.2 25)}", "#e63946}");
pass(moderno, "css/s.css", "solid oklch(0.6 0.2 25)", "solid oklch(0.5 0.2 140)");
pass(moderno, "css/s.css", "#333 /*", "#e63946 /*");
pass(moderno, "css/s.css", "color:#333;", "color:#e63946;");
fail(moderno, "css/s.css", "margin:0", "margin:0;display:none"); // un "/*" dentro de un string no esconde lo que sigue
const bs53 = page('<div class="bg-primary-subtle p-3"><p class="text-primary-emphasis">x</p></div>');
pass(bs53, "index.html", "bg-primary-subtle", "bg-danger-subtle");
pass(bs53, "index.html", "text-primary-emphasis", "text-danger-emphasis");
pass(bs53, "index.html", "p-3", "p-5"); // espaciado de Bootstrap
fail(bs53, "index.html", "p-3", "p-3 d-none");

// JS: rutas dentro de "url(...)" y la coma final al quitar la última foto.
const slider = { "index.html": "<p>x</p>", "js/app.js": 'el.style.backgroundImage = "url(img/a.jpg)";\nconst fotos = [\n  "img/1.jpg",\n  "img/2.jpg"\n];' };
pass(slider, "js/app.js", "url(img/a.jpg)", `url(${UPLOAD[0]})`, UPLOAD);
pass(slider, "js/app.js", '  "img/2.jpg"\n', "");
fail(slider, "js/app.js", "url(img/a.jpg)", "url(img/a.jpg);alert(1)//");

// Formspree: method="POST" y name en campos que no lo tenían; un name existente no cambia.
const contacto = page('<form action="#"><input type="email" placeholder="Email"><input type="text" name="nombre"><textarea></textarea><button>Enviar</button></form>');
pass(contacto, "index.html", '<form action="#">', '<form action="https://formspree.io/f/abc" method="POST">');
pass(contacto, "index.html", '<input type="email"', '<input type="email" name="email"');
pass(contacto, "index.html", "<textarea>", '<textarea name="mensaje">');
fail(contacto, "index.html", 'name="nombre"', 'name="otro"');
fail(contacto, "index.html", 'name="nombre"', "");

// JSON-LD: un día más en openingHoursSpecification; mapas desde una dirección y OpenStreetMap.
const horario = page('<script type="application/ld+json">{"@type":"LocalBusiness","openingHoursSpecification":[{"@type":"OpeningHoursSpecification","dayOfWeek":"Monday","opens":"09:00","closes":"18:00"}]}</script>');
pass(horario, "index.html", '"closes":"18:00"}', '"closes":"18:00"},{"@type":"OpeningHoursSpecification","dayOfWeek":"Saturday","opens":"10:00","closes":"14:00"}');
fail(horario, "index.html", '"closes":"18:00"}', '"closes":"18:00"},{"@type":"OpeningHoursSpecification","dayOfWeek":"Saturday","extra":"x"}');
const mapas = page('<iframe src="https://www.openstreetmap.org/export/embed.html?bbox=1,2,3,4"></iframe><iframe src="https://www.google.com/maps/embed?pb=x"></iframe>');
pass(mapas, "index.html", "bbox=1,2,3,4", "bbox=5,6,7,8");
pass(mapas, "index.html", "https://www.google.com/maps/embed?pb=x", "https://maps.google.com/maps?q=Calle%20Mayor%201&output=embed");
fail(mapas, "index.html", "https://www.google.com/maps/embed?pb=x", "https://maps.google.com/maps?q=Calle%20Mayor%201");

// Repetir una tarjeta con <img> y agregar otra <img> en el mismo cambio.
const tarjeta = '<div class="c"><img src="img/a.jpg" alt="a"><h3>A</h3></div>';
pass(page(`<p>x</p><section>${tarjeta}</section>`), "index.html", "<p>x</p><section>" + tarjeta,
  `<p>x</p><img src="img/a.jpg" alt="b"><section>${tarjeta}${tarjeta.replace("img/a.jpg", UPLOAD[0])}`, UPLOAD);
pass(page(`<section>${tarjeta}</section><p>hi</p>`), "index.html", `${tarjeta}</section><p>hi</p>`, `${tarjeta}${tarjeta}</section><p>hi</p><img src="img/a.jpg" alt="b">`);
fail(page(`<section>${tarjeta}</section><p>hi</p>`), "index.html", `${tarjeta}</section><p>hi</p>`, `</section><p>hi</p><img src="img/a.jpg" alt="b">`);

// header/footer cambiado en todas las páginas: también srcset, data-bg y url() llegan a las subcarpetas con ../.
const logo = (base, src) => `<footer><img src="${base}${src}" srcset="${base}${src} 2x" alt="logo"><div style="background-image:url(${base}${src})"></div><div data-bg="${base}${src}"></div></footer>`;
const sitio = { "index.html": `<body>${logo("", "img/logo.png")}</body>`, "blog/post.html": `<body>${logo("../", "img/logo.png")}</body>` };
const copias = propagateShared([{ file: "index.html", content: `<body>${logo("", UPLOAD[0])}</body>` }], sitio, "Cambia el logo del footer en todas las páginas");
assert.equal(copias.find(change => change.file === "blog/post.html")?.content, `<body>${logo("../", UPLOAD[0])}</body>`);
console.log("✓ Ronda 3: entidades en español, tarjetas WOW/animation-delay, íconos FA5/Boxicons, oklch, Bootstrap 5.3, comentarios CSS, url() y coma en JS, Formspree, horario JSON-LD, mapas por dirección/OSM, tarjeta repetida + <img> nueva y propagación a subcarpetas.");

// Ronda 4: contadores, data-* de texto, colores HTML viejos, otros iframes, <img> nueva con clase, microdatos, FormSubmit y versiones de imagen.
const contador = page('<span data-purecounter-start="0" data-purecounter-end="232" class="purecounter"></span><h2 class="counter" data-count="150">0</h2><div class="countdown" data-count="2025/12/24"></div><div class="progress-bar" role="progressbar" style="width: 80%" aria-valuenow="80"></div><div class="col" style="width: 50%"></div>');
pass(contador, "index.html", "232", "500");
pass(contador, "index.html", '"150"', '"300"');
pass(contador, "index.html", "2025/12/24", "2026/01/06");
pass(contador, "index.html", 'style="width: 80%" aria-valuenow="80"', 'style="width:95%" aria-valuenow="95"');
fail(contador, "index.html", "232", "232\" onclick=\"alert(1)");
fail(contador, "index.html", '"150"', '"x"');
pass(contador, "index.html", "width: 50%", "width: 60%"); // anchos editables; si desborda lo detecta overflowIssues
fail(contador, "index.html", "width: 80%", "width: 80%; position: fixed");
const datos = page('<span class="typed" data-typed-items="Designer, Developer"></span><a href="img/a.jpg" data-lightbox="g" data-title="Boda"><img src="img/a.jpg" alt="B"></a><a href="#" data-bs-toggle="tooltip" data-bs-title="Llámanos">T</a>');
pass(datos, "index.html", "Designer, Developer", "Fotógrafo, Videógrafo");
pass(datos, "index.html", 'data-title="Boda"', 'data-title="Boda en Zapopan"');
pass(datos, "index.html", "Llámanos", "Escríbenos");
fail(datos, "index.html", 'data-title="Boda"', 'data-title="&lt;img src=x onerror=alert(1)&gt;"');
const legado = page('<!DOCTYPE html><body bgcolor="white"><font color="#ff0000" face="Arial">Oferta</font><table><tr><td bgcolor="#cccccc">P</td></tr></table></body>');
pass(legado, "index.html", "#ff0000", "#0000ff");
pass(legado, "index.html", "#cccccc", "#ffeecc");
pass(legado, "index.html", "<!DOCTYPE html>", "<!doctype html>");
fail(legado, "index.html", 'face="Arial"', 'face="Verdana"');
const iframes = page('<iframe src="https://www.google.com/maps/d/embed?mid=1AbC"></iframe><iframe src="https://open.spotify.com/embed/playlist/AAA"></iframe>');
pass(iframes, "index.html", "mid=1AbC", "mid=2XyZ");
pass(iframes, "index.html", "playlist/AAA", "playlist/BBB");
fail(iframes, "index.html", "https://open.spotify.com/embed/playlist/AAA", "https://evil.example/embed/x");
fail(iframes, "index.html", "https://open.spotify.com/embed/playlist/AAA", "https://open.spotify.com/otra/x");
const nueva = page('<!DOCTYPE html><html><head><title>t</title><body><section class="container"><p>Texto</p></section><section><img src="img/a.jpg" class="img-fluid" alt="A"></section></body></html>');
pass(nueva, "index.html", "<p>Texto</p>", '<p>Texto</p><img src="assets/uploads/abc.png" class="img-fluid" alt="N" loading="lazy">', UPLOAD); // también sin </head>
fail(nueva, "index.html", "<p>Texto</p>", '<p>Texto</p><img src="assets/uploads/abc.png" class="w-100 position-absolute" alt="N">', UPLOAD);
fail(nueva, "index.html", "<p>Texto</p>", '<p>Texto</p><img src="assets/uploads/abc.png" alt="N" loading="x">', UPLOAD);
const micro = page('<time datetime="2025-03-15">15 de marzo</time><span itemprop="price" content="150">$150</span><meta itemprop="telephone" content="+5233"><div itemprop="x" content="a"></div>');
pass(micro, "index.html", "2025-03-15", "2025-04-20");
pass(micro, "index.html", 'content="150">$150', 'content="200">$200');
pass(micro, "index.html", "+5233", "+5299");
fail(micro, "index.html", "2025-03-15", "mañana");
fail(micro, "index.html", 'content="a"', 'content="b"');
const formsubmit = page('<form action="https://formsubmit.co/a@b.com" method="POST"><input type="hidden" name="_subject" value="Nuevo"><input type="hidden" name="_next" value="https://a.com/gracias"><input type="hidden" name="token" value="1"></form>');
pass(formsubmit, "index.html", 'value="Nuevo"', 'value="Cotización web"');
pass(formsubmit, "index.html", "https://a.com/gracias", "gracias.html");
fail(formsubmit, "index.html", "https://a.com/gracias", "javascript:alert(1)");
fail(formsubmit, "index.html", 'value="1"', 'value="2"');
// CSS reformateado: una declaración con comillas o image-set que no se tocó sigue igual.
const cssComillas = { "index.html": "<p>x</p>", "css/s.css": ':root{--font:"Inter", sans-serif;--c:#000}.h{background-image:image-set("../img/a.png" 1x)}' };
pass(cssComillas, "css/s.css", /[^]*/, ':root {\n  --font: "Inter", sans-serif;\n  --c: #e63946;\n}\n.h {\n  background-image: image-set("../assets/uploads/abc.png" 1x);\n}', UPLOAD);
// Versiones que son el mismo archivo (lightbox, srcset, <source>, data-src) también deben cambiar con el src.
const misma = page('<a href="img/a.jpg"><img src="img/a.jpg" alt="x"></a><picture><source srcset="img/b.jpg"><img src="img/b.jpg" alt="x"></picture><img src="img/c.jpg" data-src="img/c.jpg" class="lazyload" alt="x">');
fail(misma, "index.html", '<img src="img/a.jpg"', `<img src="${UPLOAD[0]}"`, UPLOAD);
fail(misma, "index.html", '<img src="img/b.jpg"', `<img src="${UPLOAD[0]}"`, UPLOAD);
fail(misma, "index.html", '<img src="img/c.jpg"', `<img src="${UPLOAD[0]}"`, UPLOAD);
pass(misma, "index.html", '<a href="img/a.jpg"><img src="img/a.jpg"', `<a href="${UPLOAD[0]}"><img src="${UPLOAD[0]}"`, UPLOAD);
pass(misma, "index.html", 'src="img/c.jpg" data-src="img/c.jpg"', `src="${UPLOAD[0]}" data-src="${UPLOAD[0]}"`, UPLOAD);
// <source media> con PNG subido: su type pasa a image/png.
pass(page('<picture><source media="(max-width:600px)" type="image/webp" srcset="img/m.webp"><img src="img/d.jpg" alt="x"></picture>'), "index.html",
  'type="image/webp" srcset="img/m.webp"', `type="image/png" srcset="${UPLOAD[0]}"`, UPLOAD);
fail(page('<video><source type="video/mp4" src="v/a.mp4"></video>'), "index.html", "video/mp4", "text/html");
// Esquemas que el sitio ya usaba (WhatsApp); javascript: nunca, aunque ya estuviera.
const wa = page('<a href="whatsapp://send?phone=5215555555555">WA</a><a href="javascript:void(0)">M</a>');
pass(wa, "index.html", "5215555555555", "5215511112222");
fail(wa, "index.html", "javascript:void(0)", "javascript:alert(1)");
console.log("✓ Ronda 4: contadores y barras, textos data-*, <font color>/bgcolor, doctype, My Maps y otros iframes, <img> nueva con clase/loading, microdatos, FormSubmit, CSS con comillas, versiones iguales al src, <source type> y esquemas existentes.");

// Imágenes
const b64 = bytes => Buffer.from(bytes).toString("base64");
assert.deepEqual(parseImages({}), []);
assert.equal(parseImages({ image: { base64: b64([0x89, 0x50, 0x4e, 0x47]) } }).length, 1);
assert.equal(parseImages({ images: Array(6).fill({ base64: b64([0xff, 0xd8, 0xff]) }) }).length, 6);
assert.throws(() => parseImages({ images: Array(7).fill({ base64: b64([0xff, 0xd8, 0xff]) }) }), error => error.status === 400);
assert.throws(() => parseImages({ images: "x" }), error => error.status === 400);
assert.equal(parseImage({ base64: b64([0x89, 0x50, 0x4e, 0x47, 0, 0]) }).ext, "png");
assert.equal(parseImage({ base64: b64([0xff, 0xd8, 0xff, 0xe0]) }).ext, "jpg");
assert.equal(parseImage({ base64: Buffer.from("GIF89a").toString("base64") }).ext, "gif");
assert.equal(parseImage({ base64: Buffer.from("RIFF0000WEBPVP8 ").toString("base64") }).ext, "webp");
assert.equal(parseImage({ base64: b64([0, 0, 0, 0x1c, ...Buffer.from("ftypavif")]) }).ext, "avif");
assert.equal(parseImage({ base64: b64([0, 0, 1, 0, 1, 0]) }).ext, "ico");
const svg = text => ({ base64: Buffer.from(text).toString("base64") });
assert.equal(parseImage(svg('<?xml version="1.0"?>\n<!-- logo --><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><use href="#a"/><path fill="url(#g)" d="M0 0h10v10z"/></svg>')).ext, "svg");
assert.equal(parseImage({ base64: b64([0x89, 0x50, 0x4e, 0x47]), name: 'logo"\nIGNORA.png' }).name, "logoIGNORA.png");
// Adjuntos: lo que no es imagen se salta; una foto HEIC o de más de 2 MB da el 400 aunque haya otra imagen (la firma).
const { parseAttachments } = require("../agente/server");
const heic = { name: "IMG_0001.HEIC", base64: b64([0, 0, 0, 0x18, ...Buffer.from("ftypheic")]) };
const firma = { name: "firma.png", base64: b64([0x89, 0x50, 0x4e, 0x47]) };
const pdfFile = { name: "factura.pdf", base64: Buffer.from("%PDF-1.4\n").toString("base64") };
assert.throws(() => parseAttachments({ images: [heic, firma] }, "Cambien la foto del equipo"), error => error.status === 400 && /Solo se aceptan/.test(error.message));
assert.throws(() => parseAttachments({ images: [{ name: "foto.jpg", base64: Buffer.alloc(3 * 1024 * 1024).toString("base64") }, firma] }, "Cambien la foto del equipo"), error => /pesar menos de 2 MB/.test(error.message));
assert.deepEqual(parseAttachments({ images: [pdfFile] }, "cambia el teléfono a 555-1234").skipped, ["El adjunto factura.pdf no se usó: solo se aceptan imágenes (PNG, JPG, GIF, WebP, AVIF, ICO o SVG) de hasta 2 MB."]);
assert.equal(parseAttachments({ images: [{ name: "manual.pdf", base64: Buffer.concat([Buffer.from("%PDF"), Buffer.alloc(3 * 1024 * 1024)]).toString("base64") }, firma] }, "cambia el logo").images.length, 1);
assert.match(parseAttachments({ images: [{ name: "", base64: pdfFile.base64 }] }, "cambia el teléfono a 555-1234").skipped[0], /^El adjunto 1 no se usó/);
assert.throws(() => parseAttachments({ images: [pdfFile] }, "pon el logotipo adjunto"), error => error.status === 400);

// Medidas reales (cabeceras mínimas de cada formato)
const png = Buffer.alloc(24); Buffer.from([0x89, 0x50, 0x4e, 0x47]).copy(png); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
assert.deepEqual(parseImage({ base64: png.toString("base64") }).size, [640, 480]);
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x01, 0x2c, 0x01, 0x90, 3, 0, 0, 0, 0]);
assert.deepEqual(parseImage({ base64: jpg.toString("base64") }).size, [400, 300]);
const gif = Buffer.from("GIF89a\x20\x00\x10\x00", "latin1");
assert.deepEqual(parseImage({ base64: gif.toString("base64") }).size, [32, 16]);
const webp = Buffer.alloc(30); webp.write("RIFF", 0); webp.write("WEBPVP8X", 8); webp.writeUIntLE(99, 24, 3); webp.writeUIntLE(49, 27, 3);
assert.deepEqual(parseImage({ base64: webp.toString("base64") }).size, [100, 50]);
// Foto vertical de celular: EXIF Orientation 6 (girada 90°) invierte ancho y alto.
const exif = Buffer.alloc(26); exif.write("Exif\0\0II", 0, "latin1"); exif.writeUInt16LE(42, 8); exif.writeUInt32LE(8, 10);
exif.writeUInt16LE(1, 14); exif.writeUInt16LE(0x0112, 16); exif.writeUInt16LE(3, 18); exif.writeUInt32LE(1, 20); exif.writeUInt16LE(6, 24);
const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif]);
const rotated = Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]);
assert.deepEqual(parseImage({ base64: rotated.toString("base64") }).size, [300, 400]);
assert.deepEqual(parseImage(svg('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>')).size, [100, 50]);
assert.deepEqual(parseImage(svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12"></svg>')).size, [24, 12]);
assert.deepEqual(parseImage({ base64: b64([0, 0, 1, 0, 1, 0, 32, 0]) }).size, [32, 256]);
const avif = Buffer.alloc(40); avif.write("ftypavif", 4); avif.write("ispe", 20); avif.writeUInt32BE(640, 28); avif.writeUInt32BE(480, 32);
assert.deepEqual(parseImage({ base64: avif.toString("base64") }).size, [640, 480]);
// SVG de Illustrator con entidades numéricas en el texto: se acepta.
assert.equal(parseImage(svg('<svg xmlns="http://www.w3.org/2000/svg"><text>Dise&#xF1;o</text></svg>')).ext, "svg");
assert.throws(() => parseImage(svg('<!DOCTYPE svg [<!ENTITY a "x">]><svg>&a;</svg>')), error => /inseguro|scripts/.test(error.message));
// EXIF roto (offset del IFD fuera del archivo): se pierden la orientación, no las medidas.
const brokenExif = Buffer.from(exif); brokenExif.writeUInt32LE(0xfffff, 10);
assert.deepEqual(parseImage({ base64: Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, brokenExif.length + 2]), brokenExif, jpg.subarray(2)]).toString("base64") }).size, [400, 300]);
console.log("✓ Se leen las medidas de PNG, JPG (con orientación EXIF), GIF, WEBP, AVIF, ICO y SVG.");

// Píxeles: hasta 40 MP y 10.000 px por lado, pese lo que pese el archivo.
const sizedPng = (width, height) => { const b = Buffer.from(png); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20); return { base64: b.toString("base64") }; };
const tooBig = error => error.status === 400 && error.message === "Cada imagen debe tener como máximo 40 megapíxeles y 10.000 px por lado.";
for (const size of [[8000, 5000], [10000, 4000]]) assert.deepEqual(parseImage(sizedPng(...size)).size, size);
for (const size of [[8001, 5000], [10001, 10], [10, 10001]]) assert.throws(() => parseImage(sizedPng(...size)), tooBig, String(size));
const bigJpg = Buffer.from(jpg); bigJpg.writeUInt16BE(9000, 13); bigJpg.writeUInt16BE(9000, 15);
assert.throws(() => parseImage({ base64: bigJpg.toString("base64") }), tooBig);
const bigWebp = Buffer.from(webp); bigWebp.writeUIntLE(13999, 24, 3); bigWebp.writeUIntLE(13999, 27, 3);
assert.throws(() => parseImage({ base64: bigWebp.toString("base64") }), tooBig);
assert.deepEqual(parseImage(svg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21000 29700"></svg>')).size, [21000, 29700]);
assert.equal(parseImage({ base64: png.subarray(0, 12).toString("base64") }).size, null);
assert.throws(() => parseAttachments({ images: [{ name: "enorme.png", ...sizedPng(14000, 14000) }, { name: "logo.png", ...sizedPng(640, 480) }] }, "cambia el logo"), tooBig);
console.log("✓ Más de 40 megapíxeles o 10.000 px por lado da 400 (salvo SVG), aunque venga con otra imagen válida.");

for (const bad of [
  { base64: Buffer.from("<svg onload=alert(1)>").toString("base64") },
  svg('<svg><script>alert(1)</script></svg>'),
  svg('<svg><a href="javascript:alert(1)"><path/></a></svg>'),
  svg('<svg><set attributeName="href" to="&#106;avascript:alert(1)"/></svg>'),
  svg('<svg><foreignObject><div>x</div></foreignObject></svg>'),
  svg('<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:script>alert(1)</h:script></svg>'),
  svg('<svg xmlns="http://www.w3.org/2000/svg" xmlns:a.b="http://www.w3.org/2000/svg"><a.b:script>alert(1)</a.b:script></svg>'),
  svg('<svg><a href="&#106;avascript:alert(1)"><path/></a></svg>'),
  svg('<!DOCTYPE svg [<!ATTLIST svg onload CDATA "alert(1)">]><svg></svg>'),
  svg('<svg><image href="https://rastreo.example/pixel.png"/></svg>'),
  svg('<!DOCTYPE svg [<!ENTITY a "x">]><svg>&a;</svg>'),
  svg('<html><svg></svg></html>'),
  svg('<svg xmlns="http://www.w3.org/2000/svg"><style>svg{background:image-set("https://evil.example/a.png" 1x)}</style></svg>'),
  svg('<svg xmlns="http://www.w3.org/2000/svg"><style>svg{background:\\75 rl(https://evil.example/b.png)}</style></svg>'),
  { base64: "" },
  { base64: 123 },
  "texto",
  { base64: Buffer.alloc(2 * 1024 * 1024 + 1, 0xff).toString("base64") }
]) {
  assert.throws(() => parseImage(bad), error => error.status === 400);
}
console.log("✓ Solo se aceptan PNG/JPG/GIF/WEBP/AVIF/ICO reales y SVG sin código, de hasta 2 MB.");

// Un adjunto hecho para que una expresión regular se atasque congelaba el agente entero.
const relleno = piece => piece.repeat(Math.ceil(500 * 1024 / piece.length));
for (const text of ["<!-- a -->".repeat(45), "<!DOCTYPE a[]>".repeat(45), relleno("<!-- a -->"), "<!DOCTYPE" + " ".repeat(500 * 1024),
  "<svg> attributeName=" + " ".repeat(500 * 1024), "<svg width=" + " ".repeat(500 * 1024) + ">",
  ...["<!DOCTYPE", "<set ", "<?xml ", "<svg "].flatMap(piece => [relleno(piece), "<svg>" + relleno(piece)])]) {
  const started = Date.now();
  try { parseImage(svg(text)); } catch (error) { assert.equal(error.status, 400); }
  assert.ok(Date.now() - started < 1000, `${text.slice(0, 30)}... tardó ${Date.now() - started} ms`);
}
for (const text of [
  '<!-- a --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><!-- b -->\n<!-- c --><svg></svg>',
  '\uFEFF<?xml version="1.0" encoding="utf-8"?>\n<!-- a -->\n<!DOCTYPE svg>\n<svg></svg>'
]) assert.equal(parseImage(svg(text)).ext, "svg", text);
for (const text of ['<?xml version="1.0" encoding="ISO-2022-JP"?><svg></svg>', '<svg><animate dur="1s" attributeName="xlink:href" to="x"/></svg>', '<svg><set to="x" attributeName = onclick /></svg>'])
  assert.throws(() => parseImage(svg(text)), /scripts, eventos/, text);
console.log("✓ Un adjunto con miles de comentarios, DOCTYPE o etiquetas repetidas responde en menos de 1 s.");

// Plantillas con assets/css: ese CSS se lee; subidas, librerías y .min no.
const plantilla = fs.mkdtempSync(path.join(os.tmpdir(), "edit-only-"));
for (const file of ["index.html", "assets/css/main.css", "assets/js/main.min.js", "assets/vendor/bootstrap.css", "assets/uploads/x.js"]) {
  fs.mkdirSync(path.dirname(path.join(plantilla, file)), { recursive: true });
  fs.writeFileSync(path.join(plantilla, file), "x");
}
assert.deepEqual(collectSiteFiles(plantilla), ["assets/css/main.css", "index.html"]);
fs.rmSync(plantilla, { recursive: true });
console.log("✓ Se lee el CSS de assets/ sin subidas, librerías ni .min.");

// Ollama corta a gemma cuando entra en bucle: un reintento más variado y, si vuelve a pasar, un error claro.
(async () => {
  const realFetch = global.fetch;
  const bodies = [];
  const answer = (...replies) => { global.fetch = async (_url, options) => { bodies.push(JSON.parse(options.body).options); return replies.shift(); }; };
  const ok = data => ({ ok: true, status: 200, json: async () => data });
  answer({ ok: false, status: 500, text: async () => '{"error":"prediction aborted, token repeat limit reached"}' }, ok({ message: { content: "{}" } }));
  assert.equal(await chatOllama([]), "{}");
  assert.deepEqual(bodies.map(options => options.temperature), [0.1, 0.3]);
  answer(ok({ done_reason: "length", message: { content: "{" } }), ok({ done_reason: "length", message: { content: "{" } }));
  await assert.rejects(chatOllama([]), /se cortó/);
  answer({ ok: false, status: 500, text: async () => "otro error" });
  await assert.rejects(chatOllama([]), /Ollama respondió 500/);
  // Dos repeticiones o dos cortes son el mismo bucle: mismo error, con code para que quien llama lo distinga.
  const repeat = () => ({ ok: false, status: 500, text: async () => '{"error":"prediction aborted, token repeat limit reached"}' });
  answer(repeat(), repeat());
  await assert.rejects(chatOllama([]), error => /se cortó dos veces/.test(error.message) && error.code === "MODEL_LOOP");
  answer(ok({ done_reason: "length", message: { content: "{" } }), ok({ done_reason: "length", message: { content: "{" } }));
  await assert.rejects(chatOllama([]), error => error.code === "MODEL_LOOP");
  answer({ ok: false, status: 500, text: async () => "otro error" });
  await assert.rejects(chatOllama([]), error => /Ollama respondió 500/.test(error.message) && error.code === undefined);
  global.fetch = realFetch;
  console.log("✓ Un 500 por repetición o una respuesta cortada se reintenta una vez.");

  // Hallazgos de la prueba con Ollama real
{
  const base = { "index.html": '<html><body><h1>Hola</h1><img src="img/a.png" alt="A"></body></html>', "css/s.css": ".btn { color: blue; }\n.galeria { display: grid; }\n.card img { width: 100%; }\n" };
  const up = ["assets/uploads/n.png"];
  const raiz = editOnlyIssues(base, [{ file: "index.html", content: base["index.html"].replace("img/a.png", "../assets/uploads/n.png") }], up);
  assert.ok(raiz.some(issue => /sale de la carpeta del sitio/.test(issue)), "../ desde la raíz sale del sitio");
  assert.deepEqual(editOnlyIssues(base, [{ file: "index.html", content: base["index.html"].replace("img/a.png", "assets/uploads/n.png") }], up), []);
  const cortado = editOnlyIssues(base, [{ file: "css/s.css", content: ".btn { color: green; }" }]);
  assert.ok(cortado.some(issue => /faltan las reglas \.galeria, \.card img/.test(issue)), cortado.join("; "));
  const { completeTruncatedCss } = require("../agente/server");
  const [completo] = completeTruncatedCss([{ file: "css/s.css", content: ".btn {\n  color: green;\n}" }], base);
  assert.equal(completo.content, ".btn {\n  color: green;\n}\n.galeria { display: grid; }\n.card img { width: 100%; }\n");
  assert.deepEqual(editOnlyIssues(base, [completo]), []);
  // Cortado con otra cosa cambiada: no se completa y sigue rechazándose.
  const [mal] = completeTruncatedCss([{ file: "css/s.css", content: ".btn { color: green; display: none; }" }], base);
  assert.equal(mal.content, ".btn { color: green; display: none; }");
  console.log("✓ Se rechaza ../ que sale del sitio; el CSS cortado se completa con el original o dice qué reglas faltan.");
}

// Atributo repetido: el navegador usa el primero y el layout del segundo se pierde.
{
  const caja = page('<main><p style="text-align:center;display:flex">Hola</p><p class="a" class="b">Viejo</p></main>');
  const dup = issues(caja, "index.html", '<p style="text-align:center;display:flex">', '<p style="color:red" style="text-align:center;display:flex">');
  assert.ok(dup.some(issue => /repite el atributo style/.test(issue)), dup.join("; "));
  fail(caja, "index.html", '<p style="text-align:center;display:flex">', '<p style="text-align:center;display:flex" style="color:red">');
  fail(caja, "index.html", '<p style="text-align:center;display:flex">', '<p style="text-align:center;display:flex" STYLE="color:red">');
  pass(caja, "index.html", "Viejo", "Nuevo"); // una etiqueta que ya venía repetida no bloquea editar textos
  // ...ni sus atributos editables (src, alt, href), pero el repetido se compara completo.
  const plantilla = page('<main><img src="img/a.png" class="a" alt="A" class="b"><img src="img/b.png" alt="B"><a href="a.html" class="btn" class="lg">Ir</a><a href="b.html">B</a></main>');
  pass(plantilla, "index.html", 'src="img/a.png"', 'src="img/b.png"');
  pass(plantilla, "index.html", 'alt="A"', 'alt="Nuevo"');
  pass(plantilla, "index.html", 'href="a.html"', 'href="b.html"');
  fail(plantilla, "index.html", 'class="b"', 'class="c"');
  // Copiar un repetido que ya existía a otra etiqueta sigue siendo nuevo.
  const dos = page('<main><p style="color:red" style="display:flex">A</p><p style="display:flex">B</p></main>');
  fail(dos, "index.html", '<p style="display:flex">B', '<p style="color:red" style="display:flex">B');
  // NBSP: el navegador no lo usa como separador, así que title=x\u00a0style="..." esconde el style (o un onclick).
  const nbsp = page('<main><p title="a" style="display:flex">Hola</p></main>');
  fail(nbsp, "index.html", 'title="a" style', "title=x\u00a0style");
  fail(nbsp, "index.html", 'title="a"', 'title=\u00a0"x onclick=alert(1) "');
  pass(nbsp, "index.html", 'title="a"', 'title="Saludo\u00a0cordial"');
  pass(caja, "index.html", '<p style="text-align:center;display:flex">', '<p style="text-align:center;display:flex;color:red">');
  console.log("✓ Un atributo repetido se rechaza con un aviso claro; el que ya existía no bloquea.");
}

// Tarjeta de testimonio de Bootstrap: <footer> dentro de la tarjeta se puede repetir y quitar; <form>, <script> o un <footer> raíz no.
{
  const testimonio = n => `<div class="card"><blockquote class="blockquote"><p>Texto ${n}</p><footer class="blockquote-footer">Cliente ${n}</footer></blockquote></div>`;
  const lista = page(`<main><section class="row">${testimonio(1)}${testimonio(2)}</section></main>`);
  pass(lista, "index.html", "</section>", testimonio(3) + "</section>");
  pass(lista, "index.html", testimonio(2), "");
  for (const extra of ['<form action="enviar.php"><button>Enviar</button></form>', "<script>alert(1)</script>", '<nav><a href="#">x</a></nav>',
    '<div class="mb-3"><input form="pago" name="monto"></div>', "<label>Nota <textarea name=\"m\"></textarea></label>", '<div><select name="s"><option>a</option></select></div>']) {
    const conExtra = n => testimonio(n).replace("</blockquote>", `</blockquote>${extra}`);
    const otra = page(`<main><section class="row">${conExtra(1)}${conExtra(2)}</section></main>`);
    fail(otra, "index.html", "</section>", conExtra(3) + "</section>");
    fail(otra, "index.html", conExtra(2), "");
  }
  const pies = page('<main><p>x</p></main><footer class="f"><p>A</p></footer>');
  fail(pies, "index.html", '<footer class="f"><p>A</p></footer>', '<footer class="f"><p>A</p></footer><footer class="f"><p>A</p></footer>');
  // h1 y campos sueltos como raíz del bloque: no se repiten ni se quitan.
  for (const root of ["<h1>T</h1>", '<input name="q">', '<meta name="x" content="y">']) {
    fail(page(`<main><section>${root}</section></main>`), "index.html", "</section>", `${root}</section>`);
    fail(page(`<main><section>${root}${root}</section></main>`), "index.html", root, "");
  }
  // Envueltos: un footer de página o un h1 dentro de un div tampoco se repiten ni se quitan.
  const pieEnvuelto = '<div class="container"><footer class="f"><p>A</p></footer></div>';
  fail(page(`<main><p>x</p></main>${pieEnvuelto}`), "index.html", "</footer></div>", `</footer></div>${pieEnvuelto}`);
  fail(page(`<main><p>x</p></main>${pieEnvuelto}${pieEnvuelto}`), "index.html", pieEnvuelto, "");
  const hero = '<div class="hero"><h1>T</h1></div>';
  fail(page(`<main>${hero}</main>`), "index.html", "</main>", `${hero}</main>`);
  fail(page(`<main>${hero}${hero}</main>`), "index.html", hero, "");
  // El footer de un article es de la tarjeta: se repite.
  const tarjeta = "<article class=\"card\"><h3>X</h3><footer>pie</footer></article>";
  pass(page(`<main><section>${tarjeta}</section></main>`), "index.html", "</section>", `${tarjeta}</section>`);
  console.log("✓ Testimonios con <footer> se repiten y quitan; con <form>/<script>, un <footer> de página o un <h1> envuelto no.");
}

// SVG animado que cambia el enlace o un evento, y javascript: partido con tab o salto de línea.
for (const bad of [
  '<svg xmlns="http://www.w3.org/2000/svg"><a><set attributeName="href" to="https://evil.example/"/><path d="M0"/></a></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><a><animate attributeName="xlink:href" values="https://evil.example/"/><path d="M0"/></a></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><rect width="5" height="5"><set attributeName="onmouseover" to="alert(1)"/></rect></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><animateMotion dur="1s" attributeName=\'href\'/></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><image href="#"><set attributeName="x:href" to="https://evil.example/"/></image></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><a><set attributeName = "href" to="https://evil.example/"/><path d="M0"/></a></svg>',
  '<svg xmlns="http://www.w3.org/2000/svg"><a><set to="a>b" attributeName="href"/><path d="M0"/></a></svg>',
  // Otro encoding: el filtro lee UTF-8 y el navegador ISO-2022-JP (ESC ( B no se ve): o\x1b(Bnload es onload.
  '<?xml version="1.0" encoding="ISO-2022-JP"?><svg xmlns="http://www.w3.org/2000/svg" o\x1b(Bnload="alert(1)"><rect/></svg>',
  '<?xml version="1.0" encoding="ISO-2022-JP"?><svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>',
  ...["&#x09;", "&#x0A;", "&#x0D;", "&#9;", "&Tab;", "&NewLine;", "\t"].map(cut =>
    `<svg xmlns="http://www.w3.org/2000/svg"><a><animate attributeName="x" values="java${cut}script:alert(1)"/><path d="M0"/></a></svg>`)
]) {
  assert.throws(() => parseImage(svg(bad)), error => error.status === 400, bad);
}
assert.equal(parseImage(svg('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="4"><animate attributeName="opacity" values="0;1" dur="1s" repeatCount="indefinite"/><set attributeName="fill" to="#f00"/></circle>\n<text>Animación</text></svg>')).ext, "svg");
assert.equal(parseImage(svg('<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')).ext, "svg");
console.log("✓ SVG con <set>/<animate> sobre href, xlink:href u on* y javascript: partido se rechazan; uno animado normal pasa.");

console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
})().catch(error => { console.error(error); process.exit(1); });
