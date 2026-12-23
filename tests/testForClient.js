// Textos del modelo que lee el cliente: sin nombres de archivo ni etiquetas (forClient, función pura).
const assert = require("node:assert/strict");

process.env.AGENT_SITE_DIR = __dirname; // no se usa: solo se prueba una función pura
const { forClient } = require("../agente/server");

const casos = [
  ["Se modificó el título principal en index.html según la solicitud proporcionada.", "Se modificó el título principal según la solicitud proporcionada."],
  ["Se modificó el título de la página en index.html según la solicitud.", "Se modificó el título de la página según la solicitud."],
  ["Cambié el color del botón en el archivo css/styles.css.", "Cambié el color del botón."],
  ["Cambié el texto del <h1> por \"Hola\".", "Cambié el texto del título por \"Hola\"."],
  ["El título principal ahora dice \"Hola desde Aloika\".", "El título principal ahora dice \"Hola desde Aloika\"."],
  ["Precio 9.99 y correo info@aloika.com sin tocar.", "Precio 9.99 y correo info@aloika.com sin tocar."],
];
for (const [entrada, esperado] of casos) assert.equal(forClient(entrada), esperado, entrada);
console.log(`✓ forClient: ${casos.length} casos`);
