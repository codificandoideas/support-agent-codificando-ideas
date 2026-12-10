// gemma (2B) no sabe qué es "el título", "el menú" o "el margen" en HTML/CSS: se le explica solo lo que la solicitud nombra.
const CONCEPTS = [
  ["IMAGEN", /\b(imagen|imagenes|foto|fotos|logo|logos|banner|icono|iconos)\b/,
    `IMAGEN: <img src="..."> es el archivo que se ve; si el <img> tiene srcset o su <picture> tiene <source srcset> sin media, cámbialos juntos; un <source media="..."> es otra foto (la versión móvil) y se queda. alt describe la imagen.
Una imagen de fondo es background-image: url(...) en el CSS, con la ruta relativa al .css. Una imagen subida vive en assets/uploads/ y su ruta se escribe relativa a la página.
Ejemplo: find <img src="img/equipo.jpg" alt="Equipo"> -> replace <img src="assets/uploads/NOMBRE.png" alt="Equipo"> (NOMBRE es el de la imagen subida que indica la solicitud).`],
  ["TEXTO", /texto|titulo|frase|parrafo|boton|cambia .* por|\bh[12]\b|encabezado|menu/,
    `TEXTO: un texto puede tener etiquetas en línea (<span>, <strong>, <em>, <a>); al cambiarlo, las etiquetas se quedan y solo cambia el texto de dentro.
En "cambia A por B", A es el texto que ya está y B el nuevo. "Título" es el h1/h2 visible; el <title> (pestaña) solo si la solicitud nombra la pestaña, el navegador, buscadores o SEO.
Ejemplo: find <h1>Bienvenidos a <span>Mi Empresa</span></h1> -> replace <h1>Bienvenidos a <span>Panadería Sol</span></h1>`],
  ["ESTILO", /color|margen|espaci|tamano|fuente|borde|padding|\d\s*(?:px|rem)\b|\b(?:px|rem)\b/,
    `ESTILO: un margen, tamaño o espaciado se cambia en la regla CSS que ya lo declara (en el .css o en el <style>); para medidas no se agrega style="..." a una etiqueta.
Si la solicitud nombra una sola página y la regla está en un .css que también usan otras páginas, haz el cambio y escribe en "limitations" que también afecta a esas páginas.
Ejemplo: find main { margin: 20px; } -> replace main { margin: 40px; }`],
  ["MENÚ", /menu|\bnav\b|enlace|\bpie\b(?! de (?:foto|imagen))|footer|encabezado del sitio|header|todas las paginas/,
    `MENÚ: el menú son los textos de los <a> dentro de <nav>/<header>. Pie de página = <footer>. Portada, inicio o home = index.html.
El header, el nav y el footer se repiten en todas las páginas: edítalos en UNA sola página y el agente copia el cambio a las demás con sus rutas propias (en blog/post.html los enlaces llevan ../).
Ejemplo: find <a href="blog/post.html">Blog</a> -> replace <a href="blog/post.html">Noticias</a>`]
];

const normalize = text => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function pick(request) {
  const text = normalize(request || "");
  return CONCEPTS.filter(([, pattern]) => pattern.test(text)).map(([, , help]) => help).join("\n");
}

// El criterio de "habla de una imagen" de IMAGEN y algunas palabras más (fuera de IMAGEN para no cambiar lo que se le explica
// al modelo), para decidir si un adjunto que no es imagen era el pedido.
const mentionsImage = request => [CONCEPTS.find(([name]) => name === "IMAGEN")[1], /\b(logotipos?|fotografias?|ilustracion(es)?|adjunt[oa]s?|portada)\b/]
  .some(pattern => pattern.test(normalize(request || "")));

module.exports = { pick, mentionsImage };
