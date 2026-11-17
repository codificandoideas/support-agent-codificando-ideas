// "Solo editar, no crear" y validación de imágenes subidas.
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueban funciones puras
const { editOnlyIssues, parseImage } = require("../agente/server");

const original = {
  "index.html": `<!DOCTYPE html>
<html lang="es">
<head><title>Inicio</title><style>h1 { color: navy; }</style></head>
<body>
  <h1 class="titulo">Hola</h1>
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
ok(edit('src="img/logo.png"', 'src="img/equipo.jpg"'));
ok(edit('src="img/logo.png"', 'src="assets/uploads/abc.png"'), "assets/uploads/abc.png");
ok(edit('<img src="img/equipo.jpg" alt="Equipo" />', '<img   src="img/equipo.jpg"\n   alt="Equipo">'));
console.log("✓ Se permiten textos, src/alt de imágenes y cambios de formato.");

// Rechazado
rejected(edit("Hola", "Hola <strong>mundo</strong>"));
rejected(edit("Hola", "Hola<script>alert(1)</script>"));
rejected(edit('class="titulo"', 'class="otro"'));
rejected(edit('<img src="img/logo.png" alt="Logo">', ""));
rejected(edit("color: navy", "color: red"));
rejected(edit('src="img/logo.png"', 'src="https://evil.example/x.png"'));
rejected(edit('src="img/logo.png"', 'src="assets/uploads/otra.png"'), "assets/uploads/abc.png");
rejected(edit('<img src="img/logo.png" alt="Logo">', '<img src="img/logo.png" alt="Logo" onerror="alert(1)">'));
rejected([{ file: "css/styles.css", content: "h1 { color: red; }" }]);
console.log("✓ Se rechazan etiquetas o atributos nuevos, CSS/JS e imágenes ajenas.");

// Imágenes
const b64 = bytes => Buffer.from(bytes).toString("base64");
assert.equal(parseImage(undefined), null);
assert.equal(parseImage({ base64: b64([0x89, 0x50, 0x4e, 0x47, 0, 0]) }).ext, "png");
assert.equal(parseImage({ base64: b64([0xff, 0xd8, 0xff, 0xe0]) }).ext, "jpg");
assert.equal(parseImage({ base64: Buffer.from("GIF89a").toString("base64") }).ext, "gif");
assert.equal(parseImage({ base64: Buffer.from("RIFF0000WEBPVP8 ").toString("base64") }).ext, "webp");
for (const bad of [
  { base64: Buffer.from("<svg onload=alert(1)>").toString("base64") },
  { base64: "" },
  { base64: 123 },
  "texto",
  { base64: Buffer.alloc(2 * 1024 * 1024 + 1, 0xff).toString("base64") }
]) {
  assert.throws(() => parseImage(bad), error => error.status === 400);
}
console.log("✓ Solo se aceptan PNG/JPG/GIF/WEBP reales de hasta 2 MB.");

console.log("\nRESULTADO: TODAS LAS PRUEBAS SUPERADAS.");
