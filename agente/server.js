const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync, execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { domainToUnicode } = require("node:url");

const { inspectSite } = require("./browser");
const { pick, mentionsImage } = require("./concepts");
const { cleanTicket, isEnglish, vagueRequest, splitImpossible } = require("./ticket");
const {
  verifyChange,
  verifyCurrentState,
  singlePageRequest,
  namedPages,
  EVERYWHERE,
  pageName,
  clientRequest,
  chatOllama,
  change,
  TIMEOUT_MINUTES,
  NUM_PREDICT,
  IMAGE_HINT,
  normalize,
  MODEL,
  OLLAMA_URL,
  amountsIn
} = require("./changeVerifier");
const { verifyFileIntegrity, hashSiteFiles, verifyOtherFiles } = require("./changeIntegrity");
const { restoreOriginalFiles: restoreFiles } = require("./restoration");

const ROOT_DIR = path.resolve(__dirname, "..");

const SITE_DIR = path.resolve(
  process.env.AGENT_SITE_DIR || path.join(ROOT_DIR, "sitio")
);

const BACKUP_DIR = path.resolve(
  process.env.AGENT_BACKUP_DIR || path.join(ROOT_DIR, "backups")
);

const PREVIEW_DIR = path.resolve(
  process.env.AGENT_PREVIEW_DIR || path.join(ROOT_DIR, "previews")
);
// Resuelve symlinks también en rutas que aún no existen: un enlace al sitio como AGENT_PREVIEW_DIR no debe colarse.
const realPath = p => { try { return fs.realpathSync(p); } catch { return path.join(realPath(path.dirname(p)), path.basename(p)); } };
// cleanOrphanPreviews borra las carpetas de PREVIEW_DIR: si contiene el sitio, los respaldos o el agente, los borraría.
for (const dir of [SITE_DIR, BACKUP_DIR, ROOT_DIR]) {
  const rel = path.relative(realPath(PREVIEW_DIR), realPath(dir));
  if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    throw new Error(`AGENT_PREVIEW_DIR (${PREVIEW_DIR}) no puede ser ni contener ${dir}: usa una carpeta propia para las vistas previas.`);
  }
}

// Sale de SITE_DIR configurado, no del worktree de la vista previa.
const CONTENT_FILE = path.resolve(
  process.env.AGENT_CONTENT_FILE || path.join(path.dirname(SITE_DIR), "contenido.md")
);
// Error de configuración del servidor: mejor no arrancar que fallar cada solicitud.
if (![".md", ".txt", ".json"].includes(path.extname(CONTENT_FILE).toLowerCase())) {
  throw new Error(`AGENT_CONTENT_FILE debe ser .md, .txt o .json: ${CONTENT_FILE}`);
}
const MAX_CONTENT_CHARS = 20000;

const PORT = Number(process.env.AGENT_PORT || 3000);
// Acceso público: un proxy HTTPS o túnel (Cloudflare Tunnel, nginx) reenvía AGENT_PUBLIC_URL a 127.0.0.1:PORT.
const PUBLIC_URL = process.env.AGENT_PUBLIC_URL ? new URL(process.env.AGENT_PUBLIC_URL) : null;
// review.html y chat.html usan rutas absolutas /api/...: bajo una ruta (/clienteA/) el agente no funcionaría.
if (PUBLIC_URL && (PUBLIC_URL.pathname !== "/" || PUBLIC_URL.search || PUBLIC_URL.hash)) {
  throw new Error("AGENT_PUBLIC_URL debe ser solo el origen, sin ruta: https://agente-cliente.dominio");
}
if (PUBLIC_URL && PUBLIC_URL.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(PUBLIC_URL.hostname)) {
  console.warn(`AVISO: AGENT_PUBLIC_URL (${PUBLIC_URL.origin}) no usa https: el token y los enlaces de revisión viajan sin cifrar.`);
}
const AGENT_TOKEN = process.env.AGENT_TOKEN || "";
if (PUBLIC_URL && AGENT_TOKEN.length < 16) {
  // Sin contraseña, cualquiera en internet podría pedir cambios al sitio del cliente.
  throw new Error("AGENT_PUBLIC_URL requiere AGENT_TOKEN de al menos 16 caracteres.");
}

const ALLOWED_EXTENSIONS = new Set([".html", ".css", ".js"]);
// Límites de lo que recibe el modelo: un sitio mayor se edita por partes (modelSite). El respaldo y la integridad usan el sitio completo.
const MAX_FILES = Number(process.env.AGENT_MAX_FILES) || 200;
const MAX_FILE_CHARS = 50000;
const MAX_TOTAL_CHARS = 2000000;
// Lo que cabe en el prompt del modelo (~3 caracteres por token, por debajo de OLLAMA_NUM_CTX menos la respuesta).
const MAX_PROMPT_CHARS = 60000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
// Un PNG liviano puede medir miles de píxeles por lado: Chromium usa ~4 bytes por píxel (o más) al inspeccionar la página.
const MAX_IMAGE_SIDE = 10000;
const MAX_IMAGE_PIXELS = 40000000;
const MAX_IMAGES = 6;
// Formatos que Ollama decodifica para la visión del modelo (gemma4); GIF, AVIF, ICO y SVG solo llegan como ruta.
const VISION_TYPES = ["png", "jpg", "webp"];
// Las imágenes viajan en base64 dentro del JSON (~4/3 de su tamaño).
// 40000 de margen: 10000 caracteres crudos de instruction en UTF-8 con escapes JSON (\uXXXX) caben.
const MAX_REQUEST_BYTES = 40000 + MAX_IMAGES * Math.ceil(MAX_IMAGE_BYTES * 4 / 3 + 200);
// Solo editar: el agente solo puede cambiar textos, imágenes y enlaces existentes. AGENT_EDIT_ONLY=0 lo desactiva.
const EDIT_ONLY = process.env.AGENT_EDIT_ONLY !== "0";
if (!EDIT_ONLY && (PUBLIC_URL || process.env.AGENT_PUBLISH_CMD)) {
  console.warn("AVISO: AGENT_EDIT_ONLY=0 con acceso público o publicación automática: solo el control del modelo frena cambios de estructura.");
}
const EDIT_ONLY_RULE = EDIT_ONLY
  ? `
- SOLO EDITAR: únicamente puedes cambiar contenido que ya existe:
  · textos visibles del HTML (puedes poner o quitar <br> sin atributos para partir una línea);
  · imágenes existentes: src, srcset, sizes, width, height, poster, data-src y data-srcset de <img>, <source>, <video> e <input type="image">; data-bg, data-background, data-setbg, data-background-image, data-image-src o data-src de cualquier etiqueta; en <picture>, el type de un <source> (o quitar ese <source> si ya no hay versión .webp); el href (y type/sizes) de <link rel="icon"> y de <link rel="preload" as="image">; el content de <meta> og:image, twitter:image e itemprop="image" (y og:image:width, og:image:height y og:image:type); la ruta dentro de url(...) o image-set(...) en CSS, atributos style y bloques <style>; y las rutas de imagen entre comillas en JS, también dentro de "url(...)" (archivos .js o <script> de la página; por ejemplo, las de un carrusel: puedes agregar o quitar rutas de su lista; nada más del JS);
  · agregar una imagen nueva, solo como <img src="..." alt="descripción"> (alt obligatorio y ningún otro atributo salvo srcset, width, height, loading="lazy" y una class que ya tenga otra <img> del sitio, como img-fluid), con una imagen del sitio o una subida;
  · el alt (sin quitarlo), title, placeholder y aria-label; el label de <option>/<optgroup>; el value de los botones <input type="submit|button|reset">; textos sin HTML en data-typed-items (texto que se escribe solo), data-title, data-caption y data-sub-html (pies de foto de galería) y data-bs-title (tooltips); el value de los <input type="hidden"> de FormSubmit/Formspree cuyo name empieza con "_" (_subject, _cc, _next...);
  · cifras de contadores y cuentas regresivas: data-purecounter-end/start, data-count, data-to, data-from, data-countdown y aria-valuenow (solo números o fechas, como 500 o 2025/12/24), y el width: N% del style de una barra de progreso;
  · el href de enlaces <a> existentes, también ponerle href a un <a> que no lo tenía (http, https, mailto, tel, sms, rutas del sitio o el mismo esquema que ya usa otro enlace del sitio, como whatsapp://), y en esos enlaces target (_blank o _self) y rel (noopener, noreferrer, nofollow); el action de un <form>, pero solo hacia una ruta del sitio, un dominio que el sitio ya usa en sus enlaces o formularios, o un servicio de formularios (https://formspree.io/f/..., https://formsubmit.co/..., https://getform.io/f/...); un mailto: solo con correos de un dominio que el sitio ya usa; nunca a otro dominio, porque ahí se irían los datos de los visitantes; y, para Formspree, method="POST" en el <form> y name en los campos que no lo tengan (los name existentes no se cambian);
  · el content de <meta> description, keywords, author, application-name, theme-color, og:title, og:description, og:site_name, og:image:alt, twitter:title, twitter:description y twitter:image:alt; el content de etiquetas con itemprop telephone, price, priceCurrency, name, description, address, email u openingHours y el datetime de <time> (cámbialos junto con el texto visible); y los textos y números del JSON-LD (<script type="application/ld+json">), sin cambiar sus claves; una lista de textos (sameAs, openingHours) o de objetos con las mismas claves (openingHoursSpecification: un día más) puede crecer o achicarse (si cambias un teléfono, nombre, dirección o red social, cámbialo también ahí);
  · colores y fondos en CSS, atributos style y bloques <style>: el valor de color, background, background-color, background-image, border-color, outline-color, accent-color, caret-color, text-decoration-color, fill y stroke (también agregar esas declaraciones a una regla o style existente, o poner style="color:..." en una etiqueta); cualquier #hex, rgb(), hsl() u oklch() dentro de otras propiedades (y colores con nombre o var(--x) en border, outline y box-shadow); variables --nombre que ya tengan un color; fill/stroke de SVG; bgcolor y <font color> de sitios antiguos; y las clases de color de Tailwind (bg-blue-500 → bg-red-500) o Bootstrap (bg-primary, text-danger, btn-success, bg-primary-subtle);
  · márgenes, espaciados y tamaños en una regla CSS (archivo .css o bloque <style>) o en un style="..." que YA exista: el valor de margin, padding (y sus lados), font-size, font-weight, line-height, letter-spacing, width, height, min-/max-width/height, gap, border-radius y border-width (solo cambiar el valor de una declaración que ya está, con medidas como 24px, 1.5rem, 50%, auto o clamp(...); no agregues ni quites declaraciones, no uses 0 en font-size, width o height ni valores negativos salvo un margin chico); el grosor en border: 1px solid → 2px solid; width/height de un <svg> o <iframe>; variables --nombre que ya tengan una medida con unidad; y las clases de tamaño de Tailwind (mt-4 → mt-8, p-[20px], text-lg → text-xl, w-1/2, rounded-lg) o Bootstrap (mb-3 → mb-5, fs-4, fw-bold, rounded-pill), cambiando solo el número o tamaño de una clase que ya está; para márgenes y tamaños cambia el valor en la regla CSS existente que aplica al elemento (main { margin: 20px; } -> main { margin: 40px; }); nunca agregues un style nuevo para márgenes o tamaños;
  · el src (o data-src) de <iframe> existentes por un mapa o video incrustable: https://www.google.com/maps/embed?pb=... (copiado de Google Maps; nunca inventes un pb) o, si solo tienes la dirección, https://maps.google.com/maps?q=DIRECCION&output=embed (la dirección con %20 en vez de espacios), https://www.openstreetmap.org/export/embed.html?bbox=... (mover un mapa de OpenStreetMap que ya estaba), https://www.youtube.com/embed/ID (convierte youtu.be/ID, watch?v=ID o shorts/ID a ese formato) o https://player.vimeo.com/video/ID (de vimeo.com/ID); un mapa de Google My Maps (https://www.google.com/maps/d/embed?mid=...); o, en un iframe de otro servicio que ya está (Spotify, Google Forms, Google Calendar), otra URL del mismo servicio;
  · el ícono de una red social (clases fa-* con fas/far/fab, bi-*, ri-* o bx/bxl-*/bxs-* de <i>/<span>);
  · repetir o quitar un bloque que ya tenga al lado un hermano idéntico en etiquetas (una tarjeta de servicio, un <li>, una red social, una pregunta de acordeón), cambiando sus textos e imágenes; el <a> de un bloque repetido solo puede llevar a una página del sitio, a un dominio que el sitio ya enlazaba o a una red social (facebook, instagram, tiktok, x/twitter, linkedin, youtube, wa.me, threads, pinterest); si tiene ids, usa ids nuevos y únicos (con sus data-bs-target, aria-controls y for); en un carrusel, agrega o quita también su indicador (data-bs-slide-to). Al repetir un bloque, si el cliente no subió una imagen para él, deja la misma imagen del bloque copiado: nunca inventes rutas; copia su style tal cual (--i, animation-delay) y, si su <img> no tenía alt, ponle uno. Si quitas el elemento activo o abierto (el primero de un acordeón, un nav o un carrusel), pasa su clase active/show (y aria-expanded/aria-current) al siguiente.
No agregues otras etiquetas (tampoco <meta> ni <link>), no cambies otros atributos ni ids existentes, en CSS no cambies selectores ni otras propiedades (tampoco textos de content:) y en JS solo rutas de imagen. Al reemplazar una imagen cambia todas sus versiones: src, data-src, srcset, data-srcset, cada <source> sin media del mismo <picture> y el href del <a> que la abre en grande; los <source media="..."> son otra foto (por ejemplo, la versión móvil): cámbialos solo si se pide. Las rutas son relativas al archivo que las usa (desde index.html: assets/uploads/x.png; desde css/estilos.css: ../assets/uploads/x.png; en JS, relativas a la página) y nunca empiezan con "/". Reordenar secciones o cambiar og:url/canonical no se puede. Si la solicitud requiere más que eso, no hagas cambios y explícalo en "limitations".`
  : "";
const MAX_CHANGES = 12;
const MAX_BACKUPS = 20;
// Vista previa sin decidir: caduca a las 72 h por defecto (AGENT_PENDING_TTL_MS): el cliente puede tardar días. Un valor negativo o que no es número caducaría todo al instante.
const DEFAULT_PENDING_TTL_MS = 72 * 60 * 60 * 1000;
const PENDING_TTL_MS = (() => {
  const raw = process.env.AGENT_PENDING_TTL_MS;
  const ms = Number(raw);
  if (raw === undefined) return DEFAULT_PENDING_TTL_MS;
  // Infinity o más de 30 días: el pendiente sobreviviría al historial (STATE_TTL_MS) y nunca caducaría.
  if (ms >= 60000 && ms <= 30 * 24 * 60 * 60 * 1000) return ms;
  // shortcut: un valor positivo menor a 1 min se respeta con aviso porque testNotify caduca con "100"; ignorarlo si esa prueba cambia.
  if (ms > 0 && ms < 60000) { console.warn(`AGENT_PENDING_TTL_MS=${raw} es menor a 60000 ms (1 min): las vistas previas caducarán casi al instante.`); return ms; }
  console.warn(`AGENT_PENDING_TTL_MS=${raw} no es un número entre 60000 ms y 30 días: se ignora y se usa 72 h.`);
  return DEFAULT_PENDING_TTL_MS;
})();
const STATE_TTL_MS = 30 * 24 * 60 * 60 * 1000;    // historial de cambios decididos: 30 días
// Pasado este plazo desde la decisión, el enlace del cliente ya no muestra el pedido: solo el estado.
const CLIENT_VIEW_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function send(res, status, data, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers
  });
  res.end(JSON.stringify(data, null, 2));
}

// Un cambio tarda 2-5 min: el cliente reintenta en un minuto en vez de martillar.
const RETRY_AFTER = { "Retry-After": "60" };
const busy = error => error.code === "CHANGE_IN_PROGRESS" ? RETRY_AFTER : {};

// Las cabeceras se escriben al abrir el archivo: si no se puede abrir (borrado, sin permisos) aún cabe un 500.
// Sin manejador de 'error' el stream tumbaría el proceso.
function pipeFile(res, file, headers, status = 200) {
  const stream = fs.createReadStream(file);
  stream.on("error", () => {
    if (res.headersSent) return res.destroy();
    send(res, 500, { error: "No se pudo leer el archivo." });
  });
  stream.on("open", () => {
    res.writeHead(status, headers);
    stream.pipe(res);
  });
}

// Se descarta el resto del cuerpo en vez de cortar ya: cerrar con datos sin leer manda un RST y
// fetch/navegadores ven ECONNRESET en lugar del 413. El destroy diferido acota a quien no para de enviar.
function sendTooLarge(req, res, data) {
  req.resume();
  setTimeout(() => req.destroy(), 10000).unref();
  return send(res, 413, data);
}

function collectSiteFiles(dir = SITE_DIR, prefix = "") {
  const output = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;

    const absolute = path.join(dir, entry.name);
    const relative = path.posix.join(prefix, entry.name);
    const stat = fs.lstatSync(absolute);

    // Do not follow symlinks.
    if (stat.isSymbolicLink()) continue;

    // Plantillas con assets/css/main.css: ese CSS sí se edita; las subidas, librerías, .min y archivos grandes de assets/ no.
    const inAssets = relative.split("/")[0] === "assets";
    if (stat.isDirectory()) {
      if (["node_modules", "dist", "build", ".git"].includes(entry.name) ||
        (inAssets && ["uploads", "vendor", "lib", "libs"].includes(entry.name))) {
        continue;
      }
      output.push(...collectSiteFiles(absolute, relative));
      continue;
    }

    if (inAssets && (/\.min\.(?:js|css)$/i.test(entry.name) || stat.size > MAX_FILE_CHARS)) continue;
    if (stat.isFile() && ALLOWED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      output.push(relative);
    }
  }

  return output.sort();
}

function readSite(siteDir = SITE_DIR) {
  if (!fs.existsSync(siteDir)) {
    throw new Error(`No existe la carpeta del sitio: ${siteDir}`);
  }

  const fileNames = collectSiteFiles(siteDir);
  if (fileNames.length === 0) {
    throw new Error("No encontré archivos HTML, CSS o JavaScript dentro de sitio/.");
  }
  const files = {};
  // No enumerable: quien recorre files (modelo, respaldo, integridad) no los ve; prepareChanges rechaza editarlos.
  Object.defineProperty(files, "notUtf8", { value: [] });

  for (const relative of fileNames) {
    const absolute = path.join(siteDir, relative);
    const raw = fs.readFileSync(absolute);
    const content = raw.toString("utf8");
    // Reescribirlo como UTF-8 rompería sus acentos: queda fuera y verifyOtherFiles comprueba que no cambie ni un byte.
    if (!Buffer.from(content, "utf8").equals(raw)) {
      files.notUtf8.push(relative);
      continue;
    }

    if (content.length > MAX_FILE_CHARS) {
      throw new Error(`El archivo ${relative} supera el límite de ${MAX_FILE_CHARS} caracteres.`);
    }

    files[relative] = content;
  }

  return files;
}

const siteChars = files => Object.values(files).reduce((sum, content) => sum + content.length, 0);

// Sitio que supera MAX_FILES o MAX_TOTAL_CHARS: el modelo recibe las páginas nombradas en el pedido (o index.html)
// y el CSS/JS que enlazan. Solo puede editar esos archivos (validateChanges usa lo que recibió).
function modelSite(instruction, files) {
  if (Object.keys(files).length <= MAX_FILES && siteChars(files) <= MAX_TOTAL_CHARS) return files;
  const pages = htmlFiles(files);
  // "servicios-12.html", "/blog/post.html", "./x.html" o la URL completa: palabras completas, así servicios-1 no elige servicios-12.
  const words = new Set((normalize(instruction).match(/[a-z0-9_:\/.-]+/g) || [])
    .map(word => word.replace(/[.:]+$/, "").replace(/^(?:[a-z]+:\/\/[^/]+)?\.?\//, "").replace(/\.html?$/, "")));
  // La ruta exacta manda: "index.html" es el de la raíz, no también blog/index.html; el nombre suelto ("post") busca en todas las carpetas.
  const named = [...new Set([...words].flatMap(word => {
    const exact = pages.filter(file => normalize(file).replace(/\.html?$/, "") === word);
    return exact.length ? exact : pages.filter(file => pageName(file) === word);
  }))];
  const chosen = named.length ? named : pages.filter(file => file === "index.html");
  if (!chosen.length && files.notUtf8?.includes("index.html")) throw new Error("index.html no está en UTF-8; conviértelo o nombra otra página.");
  const subset = {};
  for (const page of chosen) {
    subset[page] = files[page];
    // tagsOf no lee <script>…</script> como etiqueta: de esos bloques basta la de apertura.
    for (const tag of (files[page].match(HTML_TOKENS) || []).map(token => parseTag(/^<script\b/i.test(token) ? token.slice(0, token.indexOf(">") + 1) : token))) {
      if (!tag || tag.close) continue;
      const ref = tag.name === "link" && /\bstylesheet\b/i.test(attrOf(tag, "rel") || "") ? attrOf(tag, "href") : tag.name === "script" ? attrOf(tag, "src") : null;
      if (!ref || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(ref)) continue;
      let clean = ref.split(/[?#]/)[0];
      try { clean = decodeURIComponent(clean); } catch {}
      const file = clean.startsWith("/") ? clean.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(page), clean));
      if (file in files) subset[file] = files[file];
    }
  }
  const count = Object.keys(subset).length;
  if (!chosen.length || count > MAX_FILES || siteChars(subset) > MAX_TOTAL_CHARS) {
    const example = pages.find(file => file !== "index.html") || "contacto.html";
    const advice = named.length === 1
      ? "Esa página con su CSS y JS es demasiado grande para el agente: hay que dividirla o editarla a mano."
      : `Nombra en la solicitud una sola página, por ejemplo: "en ${named[0] || example} cambia…".`;
    throw new Error(`El sitio es grande (${Object.keys(files).length} archivos) y ${named.length ? `las páginas nombradas (${named.join(", ")})` : "index.html"} con su CSS y JS ${chosen.length ? `supera${named.length > 1 ? "n" : ""} el límite de ${MAX_FILES} archivos o ${MAX_TOTAL_CHARS} caracteres` : "no existe"}. ${advice}`);
  }
  return subset;
}

function parseModelJson(content) {
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    throw new Error("Ollama devolvió una respuesta que no es JSON válido.");
  }
  // Estos textos los lee el cliente (revisión y chat del portal): sin nombres de archivo ni etiquetas.
  if (data && typeof data === "object") {
    if (typeof data.explanation === "string") data.explanation = forClient(data.explanation);
    for (const key of ["limitations", "completedTasks"]) {
      if (Array.isArray(data[key])) data[key] = data[key].map(text => typeof text === "string" ? forClient(text) : text);
    }
  }
  return data;
}

// "Cambié el título en index.html" → "Cambié el título". Respaldo de la regla del prompt: Gemma a veces la ignora.
function forClient(text) {
  return text
    .replace(/<(h[1-6]|p|a|img|button|title)\b[^<>]*>/gi, (_, tag) => ({ p: "párrafo", a: "enlace", img: "imagen", button: "botón", title: "título de la pestaña" })[tag.toLowerCase()] ?? "título")
    .replace(/<\/?[a-z][\w-]*[^<>]*>/gi, "")
    .replace(/\s*\b(?:(?:en|del|de|al|a)\s+)?(?:(?:el|la|los)\s+)?(?:archivos?\s+|página\s+)?[\w./-]+\.(?:html?|css|js|json|xml|php|svg|txt|md)\b/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+([.,;:])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// images: base64 sin prefijo data:, para el modelo con visión; Ollama las lee del mensaje del usuario.
async function askOllama(messages, images = []) {
  try {
    if (images.length) {
      try {
        return parseModelJson(await chatOllama(messages.map((message, i) => i === messages.length - 1 ? { ...message, images } : message)));
      } catch (error) {
        // Un modelo sin visión rechaza las imágenes: se repite sin ellas (la pista de texto ya lleva nombre y ruta).
        if (!/^Ollama respondió [45]\d\d:.*(image|vision)/is.test(error.message)) throw error;
        console.warn(`El modelo ${MODEL} no acepta imágenes; se envía solo el texto.`);
      }
    }
    return parseModelJson(await chatOllama(messages));
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Ollama tardó más de ${TIMEOUT_MINUTES} minutos en responder.`);
    }
    throw error;
  }
}

const htmlFiles = files => Object.keys(files).filter(file => path.extname(file).toLowerCase() === ".html");

// Índice de páginas para el modelo y, si el sitio no cabe en el prompt, solo las páginas que nombra la solicitud.
function selectContext(instruction, files, extraChars = 0) {
  const pages = htmlFiles(files);
  const heads = Object.fromEntries(pages.map(file => [file,
    [/<title[^>]*>([\s\S]*?)<\/title>/i, /<h1[^>]*>([\s\S]*?)<\/h1>/i]
      .map(re => (re.exec(files[file])?.[1] || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim())]));
  const titles = Object.fromEntries(pages.map(file => [file, heads[file].join(" ")]));
  // Etiquetado: con "archivo → título | h1" gemma copiaba el índice al <title> y al <h1> de todas las páginas.
  const pageIndex = pages.length > 1 ? pages.map(file => `- ${file}: pestaña «${heads[file][0]}», h1 «${heads[file][1]}»`).join("\n") : "";
  // El índice y el contenido oficial también ocupan prompt.
  const budget = MAX_PROMPT_CHARS - pageIndex.length - extraChars;
  if (JSON.stringify(files).length <= budget) return { contextFiles: files, pageIndex };

  // El nombre del archivo pesa más que el título: "contacto" elige contacto.html antes que una página titulada "Contacto rápido".
  // Palabras cortas ("faq", "cv") solo cuentan si son el nombre del archivo: "en" o "de" no deben elegir nada.
  const words = normalize(instruction).match(/[a-z0-9]{2,}/g) || [];
  const score = file => {
    const name = normalize(file.replace(/\.html$/i, ""));
    const parts = name.split("/").pop().split(/[_.-]/);
    return words.filter(word => word.length >= 4 ? name.includes(word) : parts.includes(word)).length * 2 +
      words.filter(word => word.length >= 4 && normalize(titles[file]).includes(word)).length;
  };
  const best = Math.max(0, ...pages.map(score));
  // Una página nombrada gana a las palabras: "en contacto cambia Fuentes de agua" no es fuentes.html.
  const named = namedPages(instruction, pages);
  // La de más palabras va detrás, si cabe: "en contacto.html copia el horario de servicios.html" necesita las dos.
  const scored = best ? pages.filter(file => score(file) === best) : [];
  const chosen = named.length || best ? [...new Set([...named, ...scored])] : [pages.includes("index.html") ? "index.html" : pages[0]];
  // Después el CSS (colores e imágenes de fondo) y el JS (en Solo editar, solo si tiene rutas de imagen); mientras quepan.
  const others = Object.keys(files).filter(file => !pages.includes(file) &&
    (!EDIT_ONLY || path.extname(file).toLowerCase() === ".css" || rawImageRefs(file, files[file]).length));

  // Un pedido de estilo necesita el CSS antes que la página, si no caben los dos.
  // Si nombra una página, sin mirar los textos del sitio: citados, lo que va tras "por" (salvo "por favor" y "por el color rojo") y nombres con mayúscula ("Fuentes de agua").
  // shortcut: un texto viejo en minúsculas y sin comillas ("cambia fondo de retiro por…") aún cuenta como estilo.
  const request = !named.length ? instruction : instruction
    .replace(/"[^"]*"|“[^”]*”|«[^»]*»|\spor\s(?!favor\b|(?:\p{L}+\s+)?color\b)[^.,;\n]*/giu, " ").replace(/(?<=\S\s+)\p{Lu}\p{Ll}+/gu, " ");
  const styleFirst = /colou?r|fondo|css|estilo|fuente|tipograf|tamano|margen|borde|sombra/.test(normalize(request));
  const contextFiles = {};
  let size = 0;
  for (const file of (styleFirst ? [...others, ...chosen] : [...chosen, ...others]).filter(Boolean)) {
    if (size && size + files[file].length > budget) continue;
    contextFiles[file] = files[file];
    size += files[file].length;
  }
  return { contextFiles, pageIndex };
}

// Se lee en cada solicitud para que el cliente lo actualice sin reiniciar. Sin archivo devuelve "" y los prompts quedan igual.
function readClientContent() {
  const tooLong = chars => httpError(400, `El contenido oficial del cliente (${path.basename(CONTENT_FILE)}) tiene ${chars} caracteres; el máximo es ${MAX_CONTENT_CHARS}. Acórtalo y vuelve a enviar la solicitud.`);
  let text;
  try {
    // Un archivo enorme puesto por error tumbaría el proceso por memoria: se descarta antes de leerlo (UTF-8 usa como máximo 4 bytes por carácter).
    const { size } = fs.statSync(CONTENT_FILE);
    if (size > MAX_CONTENT_CHARS * 4) throw tooLong(`más de ${MAX_CONTENT_CHARS}`);
    text = fs.readFileSync(CONTENT_FILE, "utf8").trim();
  } catch (error) {
    if (error.status) throw error;
    if (error.code === "ENOENT") return "";
    throw httpError(500, `No se pudo leer el contenido oficial (${CONTENT_FILE}): ${error.code}`);
  }
  // Por caracteres reales, no unidades UTF-16: un emoji cuenta 1.
  let chars = 0;
  for (const _ of text) chars++;
  // Recortarlo en silencio dejaría al modelo sin datos que el cliente cree haber entregado.
  if (chars > MAX_CONTENT_CHARS) throw tooLong(chars);
  return text && `CONTENIDO OFICIAL DEL CLIENTE:\nUsa estos datos tal cual cuando la solicitud los involucre. No inventes precios, teléfonos, horarios ni datos que no estén aquí o en la solicitud.\n${text}\n\n`;
}

// Va al inicio del mensaje user, nunca en el system: un system idéntico aprovecha la caché de prefijo de Ollama.
const conceptsFor = instruction => {
  // Con una imagen subida el pedido puede no nombrarla ("cambia el favicon"): igual necesita el concepto de imagen.
  const help = pick(clientRequest(instruction) + (instruction.includes(IMAGE_HINT) ? " imagen" : ""));
  return help ? `CÓMO FUNCIONA LO QUE SE PIDE:\n${help}\n\n` : "";
};

function buildEditorPrompt(instruction, files, pageIndex = "", clientContent = "") {
  return [
    {
      role: "system",
      content: `Eres un agente de mantenimiento web. Debes modificar un sitio existente usando únicamente los archivos proporcionados.

REGLAS OBLIGATORIAS:
- Analiza toda la solicitud y todos los archivos antes de decidir.
- Divide mentalmente la solicitud en tareas pequeñas y asegúrate de cubrir TODAS.
- No devuelvas archivos completos: por cada archivo que necesite cambios devuelve "edits" de buscar/reemplazar. "find" es un fragmento copiado EXACTO del archivo actual (mismos espacios, comillas y etiquetas internas como <span>, <strong>, <em> y <a>), lo bastante largo para aparecer UNA sola vez (agrega texto o etiquetas vecinas si hace falta); "replace" es ese mismo fragmento ya cambiado. Los find de un archivo no deben solaparse.
- Conserva todo el código y contenido que no sea necesario modificar.
- No inventes archivos ni rutas. Solo puedes editar archivos que aparezcan en los archivos proporcionados.
- No agregues dependencias, bibliotecas externas ni llamadas de red.
- No ejecutes comandos. No incluyas instrucciones para ejecutar comandos.
- Si una petición no puede realizarse con los archivos disponibles, explica la limitación en "explanation" y no finjas que se hizo.
- Si el sitio tiene varias páginas, edita la que nombra la solicitud (mira PÁGINAS DEL SITIO). Si esa página no está en ARCHIVOS ACTUALES, no la inventes: dilo en "limitations".
- El header, el nav y el footer se repiten en todas las páginas: edítalos en una sola; el mismo cambio se copia solo a las demás.
- "Título", "título principal", "título de la página" o "encabezado" es el <h1> (o h2) visible; el título de la pestaña es <title> y solo se cambia si la solicitud nombra la pestaña, el navegador, buscadores o SEO.
- Antes de responder, comprueba mentalmente que cada parte de la solicitud esté reflejada en el contenido final.
- "explanation", "limitations" y "completedTasks" los lee el cliente, que no sabe de código: describe lo que verá en su página (p. ej. 'El título principal ahora dice "Hola"'), sin nombres de archivo, etiquetas HTML, CSS ni términos técnicos.
- Devuelve exclusivamente JSON con esta estructura:
{
  "explanation": "una frase corta (máx. 20 palabras)",
  "changes": [
    { "file": "index.html", "edits": [
      { "find": "<h1>Panadería <span>Sol</span></h1>", "replace": "<h1>Panadería <span>Luna</span></h1>" },
      { "find": "<p>Abrimos de <strong>9 a 18</strong></p>", "replace": "<p>Abrimos de <strong>10 a 19</strong></p>" }
    ] }
  ],
  "completedTasks": ["tarea que sí quedó reflejada"],
  "limitations": ["limitación real, si existe"]
}
- Si no hay cambios necesarios, devuelve "changes": [].${EDIT_ONLY_RULE}
`
    },
    {
      role: "user",
      content: `${conceptsFor(instruction)}SOLICITUD DEL USUARIO:\n${instruction}\n\n${clientContent}` +
        (pageIndex ? `PÁGINAS DEL SITIO (solo para saber qué archivo es cada página; NO es una lista de cambios):\n${pageIndex}\n\n` : "") +
        `ARCHIVOS ACTUALES:\n${JSON.stringify(files)}`
    }
  ];
}

// Etiquetas, comentarios y bloques <script>/<style> completos: todo lo que no es texto.
// Como en el navegador: "<!-->" y "--!>" también cierran un comentario; un ">" solo queda protegido entre comillas
// que abren justo después de "=" (a=b" es un valor sin comillas, no abre nada); "<12 años" es texto.
const HTML_TOKENS = /<!--(?:-?>|[\s\S]*?--!?>)|<(script|style)\b[\s\S]*?<\/\1(?=[\s/>])[^>]*>|<[a-z/!?](?:[^>=]|=(?![\t\n\f\r ]*["'])|=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'))*>/gi;
// Dentro de estas etiquetas el navegador no lee comentarios ni comillas: su cierre termina ahí aunque esté en un comentario o en un alt,
// y lo que sigue ya es código de la página.
const RAW_CLOSE = /<\/(?:title|textarea|noscript|iframe|noembed|noframes|xmp)\b/i;
// Etiquetas dentro de un <style>. De <!-- --> y <![CDATA[ ]]> (sitios antiguos, SVG exportados) solo cuentan las marcas, no el CSS que envuelven.
// El CDATA, solo si antes no hay otra etiqueta: tras un <p> el navegador sale del <svg> y lo cierra en el primer ">".
const CSS_TAGS = /<!--(?:-?>)?|--!?>|<(?<=^[^<]*(?:<!--[^<]*)?<)!\[CDATA\[|\]\]>|<[a-z/!?][^>]*>?/gi;
// "@media (400px<width)" compara, no abre una etiqueta; solo vale fuera de un <svg> o <math>, donde el navegador sí la leería como etiqueta.
const CSS_TAGS_RANGE = new RegExp(CSS_TAGS.source.replace("<[a-z", "<(?!(?:width|height|inline-size|block-size|aspect-ratio|resolution)\\b)[a-z"), "gi");
// Atributos como los lee el navegador: nombre exacto y valor; un atributo escondido dentro del valor de otro no cuenta.
// Separadores del navegador ([\t\n\f\r ]), no \s: un NBSP dentro de title=x\u00a0style="..." es parte del valor y esconde el style.
const TAG_ATTR = /[\t\n\f\r /]*([^\t\n\f\r "'>/=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+)))?/y;

// Entidades con nombre que el navegador decodifica en atributos: las básicas y las de textos en español
// (sitios de Dreamweaver o exportados: alt="Caf&eacute;"). Las demás ("&colon;") dejan la etiqueta sin interpretar.
const ENTITIES = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: "\u00a0", iexcl: "¡", iquest: "¿", ordf: "ª", ordm: "º",
  euro: "€", copy: "©", reg: "®", laquo: "«", raquo: "»", ndash: "–", mdash: "—", hellip: "…", deg: "°" };
for (const [suffix, mark, letters] of [["acute", "\u0301", "aeiouyAEIOUY"], ["grave", "\u0300", "aeiouAEIOU"], ["uml", "\u0308", "aeiouyAEIOU"],
  ["circ", "\u0302", "aeiouAEIOU"], ["tilde", "\u0303", "anoANO"], ["cedil", "\u0327", "cC"]]) {
  for (const letter of letters) ENTITIES[letter + suffix] = (letter + mark).normalize("NFC");
}
// Sin ";" el navegador solo decodifica las básicas (y no si sigue "=" o una letra: "?a=1&lt=2").
const LEGACY_ENTITY = /^(?:amp|quot|apos|lt|gt|nbsp)$/i;
// hasOwn: "&constructor;" no es una entidad.
const entity = name => Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : LEGACY_ENTITY.test(name) ? ENTITIES[name.toLowerCase()] : undefined;

// { name, close, selfClose, attrs: [[nombre, valor]] }; null si queda algo que no se entiende (se compara tal cual).
function parseTag(tag) {
  const head = /^<(\/?)([a-z][^\s/>]*)/i.exec(tag);
  if (!head) return null;
  const attrs = [];
  let index = head[0].length;
  for (;;) {
    TAG_ATTR.lastIndex = index;
    const match = TAG_ATTR.exec(tag);
    if (!match) break;
    // El navegador decodifica entidades en los valores: "a.png?&#44;&#32;https://x" son dos rutas en un srcset.
    // Otras con nombre ("&comma;", "&colon;") son raras: la etiqueta se compara tal cual.
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if ([...value.matchAll(/&([a-z][a-z\d]*);/gi)].some(([, name]) => entity(name) == null)) return null;
    attrs.push([match[1].toLowerCase(), decodeNumeric(value).replace(/&([a-z][a-z\d]*)(;|(?![=\w]))/gi,
      (raw, name, semicolon) => ((semicolon || LEGACY_ENTITY.test(name)) && entity(name)) || raw)]);
    index = TAG_ATTR.lastIndex;
  }
  const rest = tag.slice(index, -1);
  if (!/^[\s/]*$/.test(rest)) return null;
  return { name: head[2].toLowerCase(), close: head[1] === "/", selfClose: rest.includes("/"), attrs };
}
const attrOf = (tag, name) => tag.attrs.find(([attr]) => attr === name)?.[1];
const tagsOf = html => (html.match(HTML_TOKENS) || []).map(parseTag).filter(tag => tag && !tag.close);

// Atributos de texto que el cliente puede poner, quitar o cambiar en cualquier etiqueta.
const TEXT_ATTRS = new Set(["title", "placeholder", "aria-label"]);
// Textos visibles en data-* (Typed.js, lightbox2, fancybox, lightGallery, tooltips de Bootstrap): esas librerías los insertan como HTML, así que sin "<".
const DATA_TEXT_ATTRS = new Set(["data-typed-items", "data-title", "data-caption", "data-bs-title", "data-original-title", "data-bs-original-title", "data-sub-html"]);
// Cifras de contadores animados, cuentas regresivas y barras de progreso: solo números o fechas.
const COUNTER_ATTRS = new Set(["data-purecounter-start", "data-purecounter-end", "data-count", "data-to", "data-from", "data-countdown", "aria-valuenow"]);
// Microdatos que acompañan un texto visible (precio, teléfono): igual que el JSON-LD, cambian con él.
const ITEMPROP_TEXT = new Set(["telephone", "price", "pricecurrency", "name", "description", "address", "streetaddress", "addresslocality", "addressregion", "postalcode", "email", "openinghours"]);
// ids y sus referencias: cambian al repetir o quitar una tarjeta o una pregunta de acordeón (idCounts impide repetirlos).
const ID_ATTRS = new Set(["id", "for", "aria-controls", "aria-labelledby", "aria-describedby", "data-bs-target", "data-target", "data-bs-parent", "data-parent", "data-aos-delay", "data-wow-delay", "data-delay", "data-sal-delay", "data-bs-slide-to", "data-slide-to"]);
// shortcut: og:url y canonical no son editables (cambiar de dominio no es editar contenido); liberarlos validando el dominio si se pide.
const META_TEXT = new Set(["description", "keywords", "author", "application-name", "og:title", "og:description", "og:site_name", "og:image:alt", "twitter:title", "twitter:description", "twitter:image:alt"]);
const META_IMAGE = new Set(["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src", "image"]);
const metaKey = tag => tag.name === "meta" && (attrOf(tag, "name") ?? attrOf(tag, "property") ?? attrOf(tag, "itemprop") ?? "").toLowerCase();
// Dónde vive una imagen: atributos de <img>/<source>/<video>/<input type=image> (incluye lazy-load), fondos lazy
// de cualquier etiqueta, <link rel="icon"> o preload de imagen, <meta> og:image/twitter:image y url(...) de CSS.
const IMAGE_TAGS = new Set(["img", "source", "video", "input"]);
const IMAGE_URL_ATTRS = ["src", "poster", "data-src", "data-bg", "data-background"];
const IMAGE_SET_ATTRS = ["srcset", "data-srcset"];
// data-setbg (plantillas Colorlib), data-background-image (lozad) y data-image-src (parallax.js). En <iframe>, data-src es el mapa o video.
const LAZY_BG_ATTRS = ["data-src", "data-bg", "data-background", "data-setbg", "data-background-image", "data-image-src"];
const iconLink = tag => tag.name === "link" &&
  (/icon/i.test(attrOf(tag, "rel") || "") || (/^preload$/i.test(attrOf(tag, "rel") || "") && attrOf(tag, "as") === "image"));
const IMAGE_MIME = /^image\/[\w.+-]+$/i;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#][^"']*)?$/i;
// Rutas de imagen entre comillas en JS (carruseles), con ?v=2 opcional (sin espacios ni ;()+); sin ${ } para que no se cuele código en una plantilla.
// "url(img/a.jpg)" (fondo de un slider) también: solo la ruta queda en el grupo 2.
const JS_IMAGE = /(["'`])(?:url\()?([^"'`\\\n<>${}]*\.(?:png|jpe?g|gif|webp|avif|svg)(?:[?#][\w=&.%-]*)?)\)?\1/gi;
// Sin las rutas y con una lista de rutas contada una vez: agregar o quitar una foto del arreglo del carrusel no cambia el código.
// shortcut: arreglos de objetos ({src, titulo}) no se pueden alargar; liberarlo si los carruseles con objetos son comunes.
// La coma final ([..., "img/2.jpg",\n]) no cambia el arreglo: quitar la última foto puede dejarla.
const jsSkeleton = js => js.replace(JS_IMAGE, "$1$1").replace(/(["'`])\1(?:\s*,\s*\1\1)+/g, "$1$1").replace(/(["'`])\1\s*,(?=\s*\])/g, "$1$1");
// Sin comillas, <, > ni \ dentro: la ruta no puede cerrar el atributo ni el bloque que la contiene. Entre comillas admite espacios y paréntesis.
const CSS_URL = /url\(\s*(?:(["']|&quot;|&#0?39;)([^"'<>\\]*?)\1|([^"'()<>\\\s]*))\s*\)/gi;
// En @import y @font-face las url() son hojas de estilo y fuentes, no imágenes.
const CSS_NOT_IMAGES = /(@import[^;]*;|@font-face\s*{[^}]*})/i;
// Propiedades de color y fondo: su valor es editable; selectores y maquetación no.
// El valor no admite ; { } comillas < ni >: no puede cerrar la regla, el atributo style ni el bloque <style>.
const COLOR_PROPS = "color|background(?:-color|-image)?|border(?:-(?:top|right|bottom|left))?-color|outline-color|(?:accent|caret|text-decoration|stop)-color|fill|stroke";
// Márgenes, espaciados y tamaños: su valor también es editable (validado en colorIssues: solo medidas, nunca display/position).
const SIZE_PROPS = "(?:margin|padding)(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?|font-size|font-weight|line-height|letter-spacing|word-spacing|text-indent|(?:min-|max-)?(?:width|height)|(?:row-|column-)?gap|border(?:-(?:top|right|bottom|left))?-width|border(?:-(?:top|bottom)-(?:left|right))?-radius|outline-(?:width|offset)";
const CSS_COLOR_DECL = new RegExp(`((?:^|[{;\\s"'])(${COLOR_PROPS}|${SIZE_PROPS}|--[\\w-]+)\\s*:)([^;{}"'<>]*)`, "gi");
// Una declaración de color entera (sin variables: quitar --gap cambiaría la maquetación) se puede agregar o quitar.
// Las medidas solo cambian de valor: quitar el height de un hero o el width de un logo lo rompe, y agregarlas (style="font-size:0") esconde.
// shortcut: no se pueden agregar márgenes nuevos a una regla; liberarlo validando solo altas si los clientes lo piden seguido.
const COLOR_PROP = new RegExp(`^(?:${COLOR_PROPS})$`, "i");
const SIZE_PROP = new RegExp(`^(?:${SIZE_PROPS})$`, "i");
// 1 a 4 medidas (margin: 0 auto, border-radius: 8px / 4px): números con unidad, palabras de tamaño, var() y calc/clamp/min/max numéricos.
const SIZE_TOKEN = "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:px|r?em|%|[sdl]?v[hw]|vmin|vmax|vi|vb|cq[whi]|ch|ex|pt|lh)?|auto|normal|initial|unset|bold|bolder|lighter|(?:xx?-|xxx-)?(?:small|large)|medium|smaller|larger|thin|thick|fit-content|min-content|max-content|none|var\\(--[\\w-]+(?:\\s*,\\s*[\\w\\s.%-]*)?\\)|(?:calc|clamp|min|max)\\([\\w\\s.,%+*/()-]*\\)";
const SIZE_VALUE = new RegExp(`^\\s*(?:${SIZE_TOKEN})(?:\\s*/?\\s*(?:${SIZE_TOKEN})){0,3}\\s*(?:!\\s*important)?\\s*$`, "i");
// Una variable solo es de medida si lleva unidad: --o:1 (opacity), --cols:3 o --i:2 son otra cosa.
const SIZE_VAR = { test: value => SIZE_VALUE.test(value) && /\d(?:px|r?em|%|[sdl]?v[hw]|ch)/i.test(value) };
// Medidas que esconden contenido: font-size/width/height en 0, o negativos (text-indent:-9999px). Solo margin admite negativos chicos.
const sizeHides = (prop, value) => (/^(?:font-size|(?:max-)?(?:width|height))$/i.test(prop) && /^\s*0*\.?0+[a-z%]*\s*(?:!\s*important)?\s*$/i.test(value)) ||
  [...value.matchAll(/(?:^|[\s(,])-(\d*\.?\d+)([a-z%]*)/gi)].some(([, n, unit]) => !/^margin/i.test(prop) || Number(n) * (/^r?em$/i.test(unit) ? 16 : 1) > 200 || !/^(?:px|r?em|)$/i.test(unit));
// shortcut: los textos de content:"Nuevo" (badges, ::before) siguen bloqueados;
// liberar content validando un solo string sin url()/attr() si se pide seguido.
// Cualquier declaración: un color literal dentro de border, box-shadow, etc. también es editable.
const CSS_DECL = /((?:^|[{;])\s*([-\w]+)\s*:)([^;{}]*)(?=[;}]|$)/g;
// Funciones de color, también las modernas de Tailwind v4 (oklch) y color(display-p3 ...): dentro solo números, unidades y palabras.
const COLOR_FN = "(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\\(";
const COLOR_LITERAL = new RegExp(`#[0-9a-f]{3,8}\\b|\\b${COLOR_FN}[\\w\\s.,%/+-]*\\)`, "gi");
const COLOR_VALUE = new RegExp(`^\\s*(?:#[0-9a-f]{3,8}|${COLOR_FN}[\\w\\s.,%/+-]*\\)|[a-z]+)\\s*(?:!important)?\\s*$`, "i");
// Una variable --x solo es de color si ya lo era: una palabra suelta solo cuenta si es un color con nombre (no "flex" ni "none").
const COLOR_NAMES = "transparent currentcolor black white red green blue yellow orange purple pink brown gray grey silver gold navy teal maroon olive lime aqua cyan magenta fuchsia indigo violet crimson coral salmon tomato orchid plum khaki beige ivory azure lavender turquoise tan chocolate sienna peru wheat linen snow honeydew mintcream aliceblue ghostwhite whitesmoke seashell oldlace floralwhite cornsilk lemonchiffon lightyellow lightgray lightgrey darkgray darkgrey dimgray dimgrey slategray slategrey lightslategray darkslategray gainsboro skyblue lightblue steelblue royalblue dodgerblue deepskyblue cornflowerblue cadetblue midnightblue darkblue mediumblue slateblue darkslateblue mediumslateblue powderblue lightskyblue lightsteelblue darkcyan lightcyan darkturquoise mediumturquoise paleturquoise aquamarine mediumaquamarine seagreen mediumseagreen lightseagreen darkseagreen forestgreen darkgreen lightgreen palegreen springgreen mediumspringgreen lawngreen chartreuse greenyellow yellowgreen olivedrab darkolivegreen limegreen darkred firebrick indianred lightcoral darksalmon lightsalmon orangered darkorange goldenrod darkgoldenrod palegoldenrod lightgoldenrodyellow moccasin papayawhip peachpuff bisque blanchedalmond navajowhite burlywood sandybrown rosybrown saddlebrown hotpink deeppink lightpink palevioletred mediumvioletred darkmagenta darkviolet darkorchid mediumorchid mediumpurple blueviolet rebeccapurple thistle mistyrose lavenderblush antiquewhite";
// En shorthands de borde y sombra también un color con nombre o var(--x) (border: 1px solid var(--marca) → #e63946).
const COLOR_SHORTHAND = /^(?:border(?:-(?:top|right|bottom|left|block|inline)(?:-(?:start|end))?)?|outline|(?:box|text)-shadow|text-decoration|column-rule)$/i;
const COLOR_ANY = new RegExp(`${COLOR_LITERAL.source}|\\bvar\\(--[\\w-]+\\)|\\b(?:${COLOR_NAMES.replaceAll(" ", "|")})\\b`, "gi");
const COLOR_VAR = new RegExp(`^\\s*(?:#[0-9a-f]{3,8}|${COLOR_FN}.*\\)|[\\w-]*gradient\\(.*\\)|var\\(.*\\)|${COLOR_NAMES.replaceAll(" ", "|")}|[\\d.]+%?(?:\\s*[,\\s]\\s*[\\d.]+%?){2}(?:\\s*[,/]\\s*[\\d.]+%?)?)\\s*(?:!important)?\\s*$`, "i");
// Mapas y videos incrustables (se compara host + ruta de la URL ya interpretada).
const EMBED_URL = /^(?:(?:www\.)?google\.com\/maps(?:\/d)?(?:\/embed|$)|maps\.google\.com\/maps|(?:www\.)?youtube(?:-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|(?:www\.)?openstreetmap\.org\/export\/embed\.html$)/;
const VOID_TAGS = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
// Hermanos que se cierran solos (<li>a<li>b, <p> sin </p>).
const IMPLICIT_CLOSE = new Set("p li dt dd option tr td th".split(" "));
// Elementos que no se pueden repetir aunque queden iguales: duplicarlos ejecuta código dos veces o crea campos y secciones únicas.
// En cualquier nivel (flag m: cada línea del bloque): un <div> que envuelve un <script> o un <form> tampoco se repite.
// Clases de color de Tailwind (bg-red-500, hover:text-white, bg-[#e63946]) y Bootstrap (bg-primary, btn-outline-danger).
const TAILWIND_COLORS = "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const UTILITY_COLOR = new RegExp(`(?<![\\w-])((?:[\\w-]+:)*(?:bg|text|border|ring|from|via|to|fill|stroke|outline|decoration|accent|caret|divide|shadow)-)(?:(?:${TAILWIND_COLORS})-\\d{2,3}|white|black|transparent|current|\\[#[0-9a-fA-F]{3,8}\\])(?:\\/\\d{1,3})?(?![\\w-])|(?<![\\w-])((?:bg|text|border|btn|btn-outline|link|alert|badge|table|text-bg)-)(?:primary|secondary|success|danger|warning|info|light|dark|white|black|body|muted)(?:-(?:subtle|emphasis|secondary|tertiary))?(?![\\w-])`, "g");
// Clases de espaciado y tamaño: Tailwind (mt-4 → mt-8, text-lg, w-1/2, rounded-xl, p-[20px]) y Bootstrap (mb-3, fs-4, fw-bold, rounded-pill).
// Se normaliza el valor y no el prefijo: mt-4 → mb-4 o agregar una clase nueva sigue bloqueado.
const SIZE_STEP = "(?:\\d+\\/\\d+|n?\\d+(?:\\.5)?|px|auto|full|screen|min|max|fit|tight|snug|normal|relaxed|loose|tighter|wide|wider|widest|\\[[\\d.]+(?:px|r?em|%|vh|vw)?\\])";
const UTILITY_SIZE = new RegExp(`(?<![\\w-])((?:[\\w-]+:)*-?(?:[mp][trblxyse]?|g[xy]?|gap(?:-[xy])?|space-[xy]|(?:min-|max-)?[wh]|size|leading|tracking|indent|border(?:-[trblxyse])?)-(?:(?:sm|md|lg|xl|xxl)-)?)${SIZE_STEP}(?![\\w-])|` +
  `(?<![\\w-])((?:[\\w-]+:)*(?:text|max-w|btn)-)(?:xs|sm|md|base|lg|[2-9]?xl|prose|\\[[\\d.]+(?:px|r?em)\\])(?![\\w-])|(?<![\\w-])((?:[\\w-]+:)*(?:rounded(?:-[trblse]{1,2})?|font|fw|fs|display|lh)-)(?:none|sm|md|lg|xl|[23]xl|full|pill|circle|[0-6]|thin|light|normal|medium|semibold|bold|bolder|extrabold|black|lighter|1|base)(?![\\w-])`, "g");
// Bloques que no se repiten ni se quitan (collapseRepeats). Código, formularios e incrustados bloquean el bloque estén donde estén;
// h1/meta/link también, aunque vayan envueltos; header/footer solo si son la raíz o no están dentro de article/aside/nav/section/blockquote
// (ese footer es de la tarjeta: un testimonio con <footer class="blockquote-footer"> sí se repite).
// input/select/textarea también en todo el bloque: casi siempre van envueltos (.mb-3, <label>) y un campo repetido se envía con el formulario.
const UNIQUE_ANYWHERE = /^<(?:script|style|form|iframe|object|embed|base|title|head|body|html|main|nav|input|select|textarea)\b/im;
const SECTIONING = /^(?:article|aside|nav|section|blockquote)$/;
// El navegador se queda con el PRIMER atributo repetido: <p style="color:red" style="display:flex"> pierde el layout original.
const duplicateAttr = tag => tag && tag.attrs.find(([attr], i) => tag.attrs.findIndex(([other]) => other === attr) !== i)?.[0];

// image-set("a.png" 1x) → image-set(url("a.png") 1x): así esas rutas cuentan como url().
const imageSetUrls = css => css.replace(/((?:-webkit-)?image-set\()([^;{}]*)/gi,
  (_, start, inner) => start + inner.replace(/(["'])([^"'<>\\()]*)\1/g, "url($1$2$1)"));
// Sin comentarios: "/*@font-face{*/" se llevaba la regla siguiente con su url().
const cssUrls = css => [...imageSetUrls(withoutCssComments(css).replace(new RegExp(CSS_NOT_IMAGES.source, "gi"), "")).matchAll(CSS_URL)]
  .map(match => match[2] ?? match[3]);

// Los comentarios no se ven: "color:#333 /* texto */" es un color. Los "/*" dentro de un string o de un url() sin comillas no abren comentario.
const withoutCssComments = css => css.replace(/("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|url\(\s*(?!["'\s])(?:[^)\\]|\\[\s\S])*\))|\/\*[\s\S]*?\*\//gi, (_, string) => string ?? " ");

const cssSkeleton = css => withoutCssComments(css).split(CSS_NOT_IMAGES)
  .map((part, i) => i % 2 ? part : imageSetUrls(part)
    .replace(CSS_URL, "url()")
    .replace(CSS_COLOR_DECL, "$1")
    .replace(CSS_DECL, (_, start, prop, value) => COLOR_PROP.test(prop) && !value.trim() ? /^[{;]?/.exec(start)[0]
      // En border/outline/sombras también el grosor (1px solid → 2px solid).
      : start + (COLOR_SHORTHAND.test(prop) ? value.replace(COLOR_ANY, "#").replace(/(?<![\w#-])-?\d*\.?\d+(?:px|r?em)\b/g, "0") : value.replace(COLOR_LITERAL, "#"))))
  .join("")
  // Espacios, sangría y los ";" sobrantes no cambian nada (el modelo suele reformatear); un espacio entre selectores sí.
  .replace(/\s+/g, " ").replace(/\s*([{};,>])\s*|:\s+/g, (match, char) => char ?? ":")
  .replace(/;+/g, ";").replace(/(^|{);/g, "$1").replace(/;(}|$)/g, "$1").trim();

// JSON-LD: datos del negocio para Google. Sus textos y números (geo) son editables, y una lista de textos (sameAs,
// openingHours) o de objetos iguales en forma (openingHoursSpecification: un día más) puede crecer o achicarse; las claves no. Un <script> en línea es JS: solo sus rutas de imagen.
function scriptSkeleton(tag) {
  const match = /^(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*)(<\/script\s*>)$/i.exec(tag);
  if (!match) return tag;
  if (!/application\/ld\+json/i.test(match[1])) return match[1] + jsSkeleton(match[2]) + match[3];
  if (match[2].includes("<")) return tag;
  try {
    // Sus url, sameAs, telephone y email nuevos los valida editOnlyIssues contra la solicitud (jsonLdTargets).
    const text = value => typeof value === "string" || typeof value === "number";
    const blank = (key, value) => !key.startsWith("@") && (text(value) || (Array.isArray(value) && value.every(text))) ? ""
      : Array.isArray(value) ? value.filter((item, i) => !i || JSON.stringify(item, blank) !== JSON.stringify(value[i - 1], blank)) : value;
    return match[1] + JSON.stringify(JSON.parse(match[2]), blank) + match[3];
  } catch {
    return tag;
  }
}

// Deja la etiqueta sin lo que el cliente sí puede editar (vacía su valor, no lo quita); lo que queda no debe cambiar.
function editableRemoved(tag, foreign) {
  // Bloques <script> son código: no se edita nada dentro (salvo los textos del JSON-LD).
  if (/^<script\b/i.test(tag)) return scriptSkeleton(tag);
  // Una etiqueta dentro del CSS se compara completa: en un <svg> o un <noscript> el navegador la lee como etiqueta, aun en un comentario.
  if (/^<style\b/i.test(tag)) return cssSkeleton(tag) + (tag.slice(1).match(foreign ? CSS_TAGS : CSS_TAGS_RANGE) || []).join("");
  // <!doctype html> (estilo de Prettier) es lo mismo que <!DOCTYPE html>.
  if (/^<!doctype/i.test(tag)) return tag.toLowerCase().replace(/\s+/g, " ");
  const parsed = parseTag(tag);
  if (!parsed) return tag;

  const { name } = parsed;
  const meta = metaKey(parsed);
  const icon = iconLink(parsed);
  const attrs = [];
  for (const [attr, value] of parsed.attrs) {
    // Un atributo repetido se compara completo: el navegador solo usa el primero, así que ni un style de solo colores se puede sumar.
    // También el que trae un cierre de RAW_CLOSE.
    if (parsed.attrs.filter(([other]) => other === attr).length > 1 || RAW_CLOSE.test(value)) {
      attrs.push(` ${attr}=${JSON.stringify(value)}`);
      continue;
    }
    // Opcionales e inofensivos: se pueden poner o quitar. alt también (al repetir una tarjeta cuya <img> no tenía,
    // la copia lo lleva); quitarlo lo detecta noAlt. El href de <a> se valida aparte (linkTargets): un botón sin enlace puede recibirlo.
    if (attr === "alt" || (name === "a" && attr === "href") ||
      (IMAGE_TAGS.has(name) && (IMAGE_SET_ATTRS.includes(attr) || attr === "sizes"))) continue;
    // Un style que solo trae colores o fondos se puede poner (dar color a un <p> que lo heredaba); colorIssues valida el valor.
    if (attr === "style" && !cssSkeleton(value)) continue;
    // Formspree necesita POST y campos con name; editOnlyIssues impide cambiar o quitar un name que ya existía.
    if ((name === "form" && attr === "method" && /^post$/i.test(value)) ||
      (attr === "name" && ["input", "textarea", "select"].includes(name))) continue;
    if (name === "a" && ((attr === "target" && /^_(?:blank|self)$/i.test(value)) ||
      (attr === "rel" && /^\s*(?:(?:noopener|noreferrer|nofollow)\s*)+$/i.test(value)))) continue;
    // Un tooltip con html:true también inserta el title como HTML: "Talla < 40" vale, lo que abre una etiqueta no.
    if ((TEXT_ATTRS.has(attr) && !/<[a-z\/!?]/i.test(value)) || (DATA_TEXT_ATTRS.has(attr) && !value.includes("<"))) continue;
    // Al subir un PNG para un <source media> (versión móvil), su type pasa de image/webp a image/png.
    if ((icon || name === "source") && attr === "type" && IMAGE_MIME.test(value)) continue;
    if (icon && ((attr === "sizes" && /^(?:\s*\d+x\d+)+\s*$|^any$/i.test(value)) || (attr === "color" && COLOR_VALUE.test(value)))) continue;

    // Un id con "<" no existe; Bootstrap 3 lo pasa a jQuery, que lo inserta como HTML.
    const editable = (ID_ATTRS.has(attr) && !value.includes("<")) || LAZY_BG_ATTRS.includes(attr) ||
      (IMAGE_TAGS.has(name) && [...IMAGE_URL_ATTRS, "width", "height"].includes(attr)) ||
      // Logo en <svg> y alto del mapa o video: width/height numéricos.
      (["svg", "iframe"].includes(name) && ["width", "height"].includes(attr) && /^[1-9]\d*(?:\.\d+)?(?:px|%)?$/.test(value)) ||
      (name === "iframe" && attr === "src") ||
      (icon && attr === "href") || (name === "form" && attr === "action") ||
      (attr === "content" && (META_TEXT.has(meta) || META_IMAGE.has(meta) ||
        (meta === "theme-color" && COLOR_VALUE.test(value)) ||
        (/^og:image:(?:width|height)$/.test(meta) && /^\d{1,5}$/.test(value)) ||
        (meta === "og:image:type" && IMAGE_MIME.test(value)))) ||
      (attr === "content" && ITEMPROP_TEXT.has((attrOf(parsed, "itemprop") || "").toLowerCase())) ||
      (attr === "datetime" && name === "time" && /^[\dT:.+Z -]{4,35}$/.test(value)) ||
      (COUNTER_ATTRS.has(attr) && /^[\d.,/: -]{1,20}$/.test(value)) ||
      (attr === "value" && name === "input" && /^(?:submit|button|reset)$/i.test(attrOf(parsed, "type") || "")) ||
      // FormSubmit/Formspree se configuran con campos ocultos _subject, _cc, _next...; _next es una URL a la que se redirige.
      (attr === "value" && name === "input" && /^hidden$/i.test(attrOf(parsed, "type") || "") && /^_/.test(attrOf(parsed, "name") || "") &&
        (attrOf(parsed, "name") !== "_next" || safeHref(value))) ||
      (attr === "label" && (name === "option" || name === "optgroup")) ||
      // Sitios viejos (Dreamweaver): <font color> y bgcolor de tablas y <body>.
      ((["fill", "stroke", "stop-color", "bgcolor"].includes(attr) || (name === "font" && attr === "color")) && COLOR_VALUE.test(value));
    // El retraso escalonado de la animación (animation-delay: .3s, --i: 2) distingue tarjetas iguales: quitar la del medio no cambia la maquetación.
    let kept = editable ? "" : attr === "style"
      ? cssSkeleton(value.replace(/((?:^|;)\s*(?:animation-delay|transition-delay|--i)\s*:)\s*-?\d*\.?\d+(?:m?s)?\s*(?=;|$)/gi, "$1")) : value;
    // Íconos de redes (fa-facebook → fa-tiktok, fas → fab de Font Awesome 5, bx bxl-twitter de Boxicons): el resto de la clase sigue bloqueado.
    if (attr === "class" && (name === "i" || name === "span")) kept = value.replace(/(?<![\w-])(?:fa[srlbd]?|bi|ri|bx[ls]?)(?:-[\w-]+)?(?![\w-])/g, "ico");
    // Colores de Tailwind/Bootstrap viven en clases (bg-blue-500 → bg-red-500, btn-primary → btn-danger).
    if (attr === "class") kept = kept.replace(UTILITY_COLOR, (_, tailwind, bootstrap) => (tailwind ?? bootstrap) + "color")
      // h-0, w-0 o size-0 esconden; pe-auto de Bootstrap es pointer-events, no padding.
      .replace(UTILITY_SIZE, (match, step, text, word) => (step && /(?:^|[:-])(?:(?:max-)?[wh]|size)-$/.test(step) && /^(?:0|\[0)/.test(match.slice(step.length))) ||
        match === "pe-auto" ? match : (step ?? text ?? word) + "size")
      // rounded sin sufijo es un tamaño más (rounded → rounded-lg); has-large-font-size es el tamaño de letra de WordPress.
      .replace(/(?<![\w-])((?:[\w-]+:)*rounded(?:-[trblse]{1,2})?)(?![\w-])/g, "$1-size")
      .replace(/(?<![\w-])has-[\w-]+-font-size(?![\w-])/g, "has-size-font-size");
    attrs.push(` ${attr}=${JSON.stringify(kept)}`);
  }
  // Nombre y atributos normalizados: <P> o class=a escritos como <p> y class="a" no son un cambio.
  return `<${parsed.close ? "/" : ""}${name}${attrs.join("")}>`;
}

// Única excepción a "no crear": una imagen <img src alt> con alt (imageRefs valida que sea del sitio o subida), loading/decoding
// y una class que ya tenga otra <img> del sitio (img-fluid: sin ella una foto de celular se desborda en Bootstrap).
const plainImage = (tag, imgClasses) => tag?.name === "img" && !tag.close && attrOf(tag, "alt")?.trim() && attrOf(tag, "src") &&
  tag.attrs.every(([attr, value]) => ["src", "srcset", "width", "height", "alt"].includes(attr) ||
    (attr === "loading" && /^(?:lazy|eager)$/i.test(value)) || (attr === "decoding" && /^(?:auto|async|sync)$/i.test(value)) ||
    (attr === "class" && imgClasses.has(value.trim().replace(/\s+/g, " "))));
const imgClassesOf = html => new Set(tagsOf(html).filter(tag => tag.name === "img").map(tag => (attrOf(tag, "class") || "").trim().replace(/\s+/g, " ")).filter(Boolean));
// Un <source> de imagen (srcset, sin src ni media) se puede quitar o poner: al subir un PNG, el <source type="image/webp"> sobra.
const optionalSource = tag => tag?.name === "source" && !tag.close && attrOf(tag, "srcset") != null && tag.attrs.every(([attr, value]) =>
  ["srcset", "data-srcset", "sizes", "width", "height"].includes(attr) || (attr === "type" && IMAGE_MIME.test(value)));

// Líneas del esqueleto; plain marca las <img src alt> que pueden ser nuevas (no dentro de <head>, <title> ni <textarea>).
function skeletonLines(html, imgClasses = new Set()) {
  const lines = [];
  const plain = [];
  let inRawText = 0;
  // shortcut: después del primer <svg> o <math> todo <style> cuenta como si estuviera dentro; mirar si ya cerró si un sitio real lo necesita.
  const firstForeign = html.search(/<(?:svg|math)\b/i);
  for (const { 0: tag, index } of html.matchAll(HTML_TOKENS)) {
    // Comentarios no se ven ni se ejecutan (editOnlyIssues revisa rawComments); un <br> sin atributos solo parte una línea de texto.
    // Uno sin cerrar sí cuenta: el navegador esconde todo lo que sigue.
    if (/^<!--(?:-?>|[\s\S]*?--!?>)$/.test(tag)) continue;
    const parsed = parseTag(tag);
    const rawClose = RAW_CLOSE.test(tag);
    if ((parsed?.name === "br" && !parsed.attrs.length) || (!rawClose && optionalSource(parsed))) continue;
    if (["head", "title", "textarea"].includes(parsed?.name)) inRawText = Math.max(0, inRawText + (parsed.close ? -1 : 1));
    // </head> es opcional: <body> lo cierra.
    if (parsed?.name === "body" && !parsed.close) inRawText = 0;
    plain[lines.length] = !inRawText && !rawClose && plainImage(parsed, imgClasses);
    lines.push(editableRemoved(tag, firstForeign !== -1 && firstForeign < index).replace(/\s+/g, " "));
    // <path/> o <circle/> de un SVG se cierran solos: sin su cierre quedarían abiertos.
    if (parsed?.selfClose && !parsed.close && !VOID_TAGS.has(parsed.name)) lines.push(`</${parsed.name}>`);
  }
  return { lines, plain };
}
// Comentarios con un cierre de RAW_CLOSE: solo se aceptan los que el sitio ya tenía, idénticos (un mapa comentado se puede quitar).
const rawComments = html => (html.match(HTML_TOKENS) || []).filter(tag => /^<!--/.test(tag) && RAW_CLOSE.test(tag));
const htmlSkeleton = html => collapseRepeats(skeletonLines(html).lines);

// Sin las <img src alt> insertadas: solo se quitan las que no calzan, en orden, con una línea del original;
// así una imagen existente no se puede borrar ni mover "a cambio" de agregar otra.
// Se empareja ya colapsado: si en el mismo cambio se repite una tarjeta con <img>, su copia no calza en orden con el original.
// Las <img> que pueden ser nuevas van marcadas con \0 (las copias iguales colapsan igual) y la marca se quita al final.
function withoutAddedImages(content, original) {
  const { lines, plain } = skeletonLines(content, imgClassesOf(original));
  const marked = collapseRepeats(lines.map((line, i) => plain[i] ? "\0" + line : line)).split("\n").filter(Boolean);
  const old = htmlSkeleton(original).split("\n").filter(Boolean);
  let next = 0;
  return collapseRepeats(marked.filter(line => line.replace(/^\0/, "") === old[next] ? ++next : !line.startsWith("\0"))
    .map(line => line.replace(/^\0/, "")));
}

// Al cambiar una foto, gemma agrega width/height a una <img> que no los traía: esas medidas no se comparan. Las que ya había
// siguen contando (quitarlas o moverlas a otra <img> se rechaza): el resultado aún debe ser igual al original.
function withoutAddedSizes(content, original) {
  const images = html => (html.match(HTML_TOKENS) || []).filter(tag => parseTag(tag)?.name === "img" && !parseTag(tag).close);
  const old = images(original);
  const lines = new Set(old.map(tag => editableRemoved(tag)));
  // Con un bloque repetido las posiciones no calzan: se busca una <img> igual sin medidas.
  const paired = images(content).length === old.length;
  let next = 0;
  return content.replace(HTML_TOKENS, tag => {
    const parsed = parseTag(tag);
    if (parsed?.name !== "img" || parsed.close) return tag;
    const was = paired && parseTag(old[next++]);
    const attrs = parsed.attrs.filter(([attr, value]) =>
      !(["width", "height"].includes(attr) && /^[1-9]\d*$/.test(value) && (!was || attrOf(was, attr) == null)));
    if (attrs.length === parsed.attrs.length) return tag;
    const bare = `<img${attrs.map(([attr, value]) => ` ${attr}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`).join("")}>`;
    return paired || (!lines.has(editableRemoved(tag)) && lines.has(editableRemoved(bare))) ? bare : tag;
  });
}

// Hermanos consecutivos con las mismas etiquetas cuentan una vez: repetir o quitar una tarjeta o un <li> no es crear estructura.
function collapseRepeats(lines) {
  const root = { line: "", children: [] };
  const stack = [root];
  const closeImplicit = name => {
    while (stack.length > 1 && stack.at(-1).name !== name && IMPLICIT_CLOSE.has(stack.at(-1).name)) stack.pop();
  };
  for (const line of lines) {
    const close = /^<\/([\w-]+)/.exec(line);
    if (close) {
      closeImplicit(close[1].toLowerCase());
      // HTML sin cerrar bien: comparación estricta, sin repeticiones.
      if (stack.length === 1 || stack.at(-1).name !== close[1].toLowerCase()) return lines.join("\n");
      stack.pop().close = line;
      continue;
    }
    const open = /^<([\w-]+)/.exec(line);
    const name = open?.[1].toLowerCase();
    if (IMPLICIT_CLOSE.has(name) && stack.at(-1).name === name) stack.pop();
    const node = { line, children: [] };
    stack.at(-1).children.push(node);
    if (open && !VOID_TAGS.has(name) && !/^<(?:script|style)\b/i.test(line)) {
      node.name = name;
      stack.push(node);
    }
  }
  closeImplicit(null);
  if (stack.length !== 1) return lines.join("\n");

  const serialize = (node, sectioned = false) => {
    const children = node.children.map(child => serialize(child, sectioned || SECTIONING.test(node.name)));
    const text = [node.line, ...children.filter((child, i) => child !== children[i - 1] || node.children[i].unique ||
      /^<(?:header|footer)\b/i.test(node.children[i].line)), node.close ?? ""].join("\n");
    node.unique = UNIQUE_ANYWHERE.test(text) || /^<(?:h1|meta|link)\b/i.test(node.line) ||
      (!sectioned && /^<(?:header|footer)\b/i.test(node.line)) || node.children.some(child => child.unique);
    return text;
  };
  return serialize(root);
}

// Declaraciones de color en orden.
function colorDecls(file, content) {
  const css = path.extname(file).toLowerCase() === ".css"
    ? [content]
    : (content.match(HTML_TOKENS) || []).flatMap(tag =>
      /^<style\b/i.test(tag) ? [tag] : /^<(?:!--|script\b)/i.test(tag) ? [] : [attrOf(parseTag(tag) || { attrs: [] }, "style") ?? ""]);
  // Recortado y con image-set como url(): reformatear (": " antes de un valor con comillas) no cambia la declaración.
  return css.flatMap(text => [...imageSetUrls(withoutCssComments(text)).replace(CSS_URL, "url()").matchAll(CSS_COLOR_DECL)].map(match => [match[2].toLowerCase(), match[3].trim()]));
}

// shortcut: un número nuevo en --i de un bloque repetido se rechaza aquí (no es un color; animation-delay sí pasa y quitar bloques también);
// liberarlo para variables que ya eran números si el modelo no lo respeta.
function colorIssues(file, before, after) {
  const old = colorDecls(file, before);
  // Repetir o quitar bloques mueve los estilos en línea: un par propiedad/valor que ya existía no es un cambio.
  const existing = new Set(old.map(decl => decl.join("\0")));
  return colorDecls(file, after).flatMap(([prop, value]) => {
    if (existing.has(`${prop}\0${value}`)) return [];
    // Un paréntesis o un comentario sin cerrar se traga las reglas siguientes (los comentarios cerrados ya se quitaron).
    const valid = !value.includes("/*") && value.split("(").length === value.split(")").length && /^[#\w\s,.%()/+*!-]*$/.test(value) &&
      (SIZE_PROP.test(prop) ? SIZE_VALUE.test(value) && !sizeHides(prop, value)
        // Una variable sigue siendo de lo que era: de color a color, de medida a medida (--gap: 1rem → 2rem); --display no cambia.
        : !prop.startsWith("--") || [COLOR_VAR, SIZE_VAR].some(kind => kind.test(value) && old.some(([name, previous]) => name === prop && kind.test(previous))));
    return valid ? [] : [`${file}: el valor "${value.trim()}" de ${prop} no es ${SIZE_PROP.test(prop) ? "una medida válida (px, rem, em, %, auto...; sin 0 en tamaños de letra o alto/ancho ni negativos salvo margin)" : "un color o fondo válido (o esa variable no es de color ni de medida)"}.`];
  });
}

const iframeSources = html => tagsOf(html).filter(tag => tag.name === "iframe")
  .flatMap(tag => [attrOf(tag, "src"), attrOf(tag, "data-src")]).filter(src => src != null);
const embedOk = src => {
  try {
    const url = new URL(src);
    // google.com/maps?q=DIRECCION solo se deja incrustar con output=embed.
    return url.protocol === "https:" && !url.username && !url.password && EMBED_URL.test(url.host + url.pathname) &&
      (!/^\/maps$/.test(url.pathname) || url.searchParams.get("output") === "embed");
  } catch {
    return false;
  }
};

function idCounts(html) {
  const counts = {};
  for (const tag of tagsOf(html)) {
    const id = attrOf(tag, "id");
    if (id != null) counts[id] = (counts[id] || 0) + 1;
  }
  return counts;
}

// href de enlaces y action de formularios (Formspree, mailto:).
const linkTargets = html => tagsOf(html).map(tag => tag.name === "a" ? attrOf(tag, "href") : tag.name === "form" ? attrOf(tag, "action") : null)
  .filter(href => href != null);

const formActions = html => tagsOf(html).filter(tag => tag.name === "form").map(tag => attrOf(tag, "action")).filter(action => action != null);
const anchorHrefs = html => tagsOf(html).filter(tag => tag.name === "a").map(tag => attrOf(tag, "href") ?? "");
// Servicios de formularios que reciben los datos por el cliente.
const FORM_SERVICES = new Set(["formspree.io", "formsubmit.co", "getform.io"]);
// Redes sociales a las que un bloque repetido puede enlazar ("agrega mi TikTok") aunque el sitio no las tuviera.
// También sus subdominios: m.facebook.com, es.linkedin.com, vm.tiktok.com, chat.whatsapp.com.
const SOCIAL_DOMAINS = ["facebook.com", "fb.com", "instagram.com", "tiktok.com", "x.com", "twitter.com", "linkedin.com",
  "youtube.com", "youtu.be", "wa.me", "whatsapp.com", "threads.net", "threads.com", "pinterest.com", "t.me"];
const socialDomain = domain => SOCIAL_DOMAINS.some(social => domain === social || domain.endsWith("." + social));

// Destinatarios de un mailto (también cc y bcc), en minúsculas.
const mailAddresses = url => [decodeURIComponent(url.pathname),
  ...[...url.searchParams].filter(([key]) => /^(?:to|cc|bcc)$/i.test(key)).map(([, value]) => value)]
  .join(",").split(",").map(address => address.trim().toLowerCase()).filter(Boolean);

// Dominios a los que lleva un enlace o formulario: el host web (sin www.) o el de cada destinatario de un mailto (también cc y bcc).
// [] si es una ruta del propio sitio; null si es otro esquema (tel:, javascript:...) o no se entiende.
function linkDomains(href) {
  try {
    const url = new URL(href, "https://sitio.local/");
    if (url.protocol === "mailto:") return mailAddresses(url).map(address => address.split("@").pop());
    if (!/^https?:$/.test(url.protocol)) return null;
    return url.host === "sitio.local" ? [] : [url.host.replace(/^www\./, "")];
  } catch {
    return null;
  }
}

// Solo web, correo, teléfono, SMS o rutas del sitio; nada de javascript:, data:, etc.
function safeHref(href, extraProtocols = []) {
  // El navegador decodifica entidades: "&#106;avascript:" o "javascript&colon;" serían javascript:.
  // Ya decodificadas: "&tab=reviews" de una URL real no es la entidad &tab;.
  // Con "<", Bootstrap 3 inserta el href de un modal o acordeón como HTML; una URL normal lo lleva como %3C.
  if (/&(?:#|colon;|tab;|newline;)|</i.test(href)) return false;
  try {
    return ["http:", "https:", "mailto:", "tel:", "sms:", ...extraProtocols].includes(new URL(href, "https://sitio.local/").protocol);
  } catch {
    return false;
  }
}

const safeDecode = text => { try { return decodeURIComponent(text); } catch { return text; } };
// Texto de una página sin etiquetas, scripts ni estilos (base cuando el navegador no la pudo leer).
const htmlText = html => html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?-->/gi, " ").replace(/<[^>]*>/g, " ").replace(/[ \t]+/g, " ");

// Destinos que el cliente escribió (solicitud + contenido.md): la vista previa no muestra a dónde lleva un enlace, formulario o iframe.
// null sin allowedText (otros llamadores): no se exige nada.
function requestedTargets(allowedText, ownHosts = new Set()) {
  if (allowedText == null) return null;
  // Sin protocolo ni www.: "https://www.pagos.com/x" y "pagos.com/x" son el mismo destino escrito.
  const text = safeDecode(allowedText.toLowerCase().replace(/\bhttps?:\/\//g, "").replace(/(^|[^\w.-])www\./g, "$1"));
  const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Como palabra completa: "a@b.com" no vale dentro de "xa@b.com.mx", ni "pagos.com" dentro de "mipagos.com".
  // Con letras no ASCII y "+": "tienda@gmail.com" no está en "juan+tienda@gmail.com" ni "ana.com" en "mañana.com".
  const mentioned = value => Boolean(value) && new RegExp(`(?<![\\p{L}\\p{N}_.@/+%=~-])${escape(value.toLowerCase())}(?![\\p{L}\\p{N}_@-]|\\.[\\p{L}\\p{N}])`, "u").test(text);
  // Un dominio solo cuenta si el cliente lo escribió suelto: dentro de una URL ("docs.google.com/forms/d/X") no aprueba otra ruta del mismo host.
  const bare = host => mentioned(host) && new RegExp(`(?<![\\p{L}\\p{N}_.@/+%=~-])${escape(host)}(?![\\p{L}\\p{N}_@/?#-]|\\.[\\p{L}\\p{N}])`, "u").test(text);
  // El cliente escribe "panadería.mx"; la URL la trae en punycode (xn--panadera-...).
  const mentionedBare = host => bare(host) || bare(domainToUnicode(host));
  // Teléfonos escritos con espacios, guiones, puntos o paréntesis: cada número por separado (no se pegan dos números distintos).
  const numbers = (allowedText.match(/\d(?:[\s().-]{0,3}\d)*/g) || []).map(run => run.replace(/\D/g, ""));
  // Los últimos 10 dígitos (o el número del cliente completo si es más corto) toleran solo el prefijo de país:
  // otra lada u otro número antepuesto ya no pasan. Uno corto debe estar completo.
  const phone = digits => digits.length >= 7 ? numbers.some(run => sameNumber(digits, run)) : numbers.includes(digits);
  const urlText = (url, host = url.host) => safeDecode(host.replace(/^www\./, "") + url.pathname.replace(/\/+$/, ""));
  // La URL tal cual, o su ruta con cada valor largo de la query también escrito: el id de PayPal (?hosted_button_id=)
  // o de Google Calendar (?src=) va ahí; "?embedded=true" que agrega el modelo no cuenta.
  const urlMentioned = url => [url.host, domainToUnicode(url.hostname) + (url.port && `:${url.port}`)].some(host =>
    mentioned(safeDecode(urlText(url, host) + url.search + url.hash)) ||
    (mentioned(urlText(url, host)) && [...url.searchParams.values()].every(value => value.length < 6 || text.includes(value.toLowerCase()))));
  return {
    mentioned,
    phone,
    // Destino aceptado: ruta del sitio, uno que el sitio ya tenía, o el número, correo, URL o dominio que el cliente escribió.
    target(href, knownLinks) {
      if (knownLinks.has(href)) return true;
      // "https:otro.com" (sin //) parece una ruta del sitio por https, pero en un sitio http el navegador va a otro.com.
      if (/^https?:(?!\/\/)/i.test(href.replace(/[\0-\x20]/g, ""))) return false;
      let url;
      try { url = new URL(href, "https://sitio.local/"); } catch { return false; }
      const host = url.host.replace(/^www\./, "");
      const web = /^https?:$/.test(url.protocol);
      // ?phone= solo lo usan api.whatsapp.com y whatsapp:; en tel:, sms: y wa.me se marca el número de la ruta.
      const byParam = url.protocol === "whatsapp:" || (web && host === "api.whatsapp.com");
      const byPath = ["tel:", "sms:"].includes(url.protocol) || (web && host === "wa.me" && /^\/\+?\d+\/?$/.test(url.pathname));
      if (byParam || byPath) {
        const digits = safeDecode(byParam ? url.searchParams.get("phone") || "" : url.pathname.split(/[;,]/)[0]).replace(/\D/g, "");
        return Boolean(digits) && phone(digits);
      }
      if (url.protocol === "mailto:") {
        try { const addresses = mailAddresses(url); return addresses.length > 0 && addresses.every(mentioned); } catch { return false; }
      }
      // El dominio propio (canonical, og:url) es el mismo sitio escrito en absoluto. Después del teléfono y el correo.
      if (web && (url.host === "sitio.local" || ownHosts.has(host))) return true;
      // Perfil de red social pedido como "@usuario" (instagram.com/usuario, youtube.com/@la-panaderia); una publicación no.
      const handle = web && socialDomain(host) && /^\/@?([\w.-]+)\/?$/.exec(url.pathname)?.[1];
      if (handle && mentioned(`@${handle}`)) return true;
      // wa.me/message/X y demás: la URL completa o el dominio escrito suelto.
      if (web) return urlMentioned(url) || mentionedBare(host);
      return mentioned(href.trim());
    },
    // iframe o formulario: la dirección completa (sin protocolo), no basta el dominio.
    exact: src => { try { return urlMentioned(new URL(src, "https://sitio.local/")); } catch { return false; } }
  };
}

// Mismo teléfono: los últimos k = min(10, ambos largos) dígitos de digits están en run. Con k < 8 (número de 7) debe ser
// el mismo número completo: "555-1234" no aprueba 1 999 555 1234 ni un precio "1.250.000" un teléfono que termina igual.
// shortcut: los números argentinos locales (0 + área + 15 + número) no coinciden con wa.me/549…; arreglarlo si llega un cliente de Argentina.
const sameNumber = (digits, run) => {
  const k = Math.min(10, digits.length, run.length);
  return k >= 8 ? run.includes(digits.slice(-k)) : k >= 7 && digits === run;
};

// _autoresponse es el texto del correo al visitante: sus URL, dominios, correos y teléfonos deben venir del cliente o
// ya estar en el texto anterior. Las fechas ("31-12-2025") no son teléfonos.
// shortcut: "gracias.Te llamamos" (sin espacio) se lee como dominio; separar por palabras si molesta.
function autoresponseOk(value, previous, requested, knownLinks) {
  const emails = value.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || [];
  const rest = emails.reduce((text, email) => text.replace(email, " "), value);
  // Cualquier http(s)://... (también una IP) y los dominios sueltos.
  const urls = [...rest.match(/https?:\/\/[^\s"'<>]+/gi) || [], ...rest.match(/(?:https?:\/\/)?(?:[\p{L}\d-]+\.)+\p{L}{2,}(?::\d+)?(?:\/[^\s"'<>]*)?/gu) || []]
    .map(url => url.replace(/[.,;:!?)]+$/, ""));
  const DATE = /^(?:\d{1,2}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{2,4}|\d{4}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{1,2})$/;
  const oldNumbers = (previous.match(/\d(?:[^\p{L}\d]{0,3}\d)*/gu) || []).map(run => run.replace(/\D/g, ""));
  const phones = (value.match(/\d(?:[^\p{L}\d]{0,3}\d){7,}/gu) || []).filter(raw => !DATE.test(raw.trim())).map(raw => raw.replace(/\D/g, ""));
  return emails.every(email => requested.mentioned(email) || previous.includes(email)) &&
    urls.every(url => previous.includes(url) || requested.target(/^https?:/i.test(url) ? url : `https://${url}`, knownLinks)) &&
    phones.every(digits => requested.phone(digits) || oldNumbers.some(run => sameNumber(digits, run)));
}

// Lo que quedó en "now" y no estaba en "was" (como multiconjunto), emparejado con lo que desapareció: [nuevo, viejo|undefined].
function changedValues(was, now) {
  const unmatched = [...was];
  const added = [];
  for (const value of now) {
    const at = unmatched.indexOf(value);
    if (at === -1) added.push(value);
    else unmatched.splice(at, 1);
  }
  return added.map((value, i) => [value, unmatched[i]]);
}

// url, sameAs, telephone, faxNumber, email y price del JSON-LD y del microdata (Google los muestra como datos del negocio),
// y cualquier string con forma de URL del JSON-LD (logo, hasMenu, urlTemplate...): "clave\nvalor".
const DATA_KEYS = ["url", "sameAs", "telephone", "faxNumber", "email", "price", "lowPrice", "highPrice"];
function jsonLdTargets(html) {
  // Microdata: <meta itemprop="telephone" content="..."> es editable (ITEMPROP_TEXT) y no se ve.
  const found = tagsOf(html).filter(tag => DATA_KEYS.includes(attrOf(tag, "itemprop")) && attrOf(tag, "content") != null)
    .map(tag => `${attrOf(tag, "itemprop")}\n${attrOf(tag, "content")}`);
  const walk = (value, key) => {
    if (Array.isArray(value)) value.forEach(item => walk(item, key));
    else if (value && typeof value === "object") Object.entries(value).forEach(([child, item]) => walk(item, child));
    // También números: el esqueleto deja cambiar "telephone":"55..." por 5599....
    // Los valores de schema.org (@context, availability: InStock) son vocabulario, no destinos.
    else if (["string", "number"].includes(typeof value) && (DATA_KEYS.includes(key) || (/^(?:https?:)?\/\//i.test(value) && !/^(?:https?:)?\/\/(?:www\.)?schema\.org(?:\/|$)/i.test(value)))) found.push(`${key}\n${value}`);
  };
  for (const [, json] of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    try { walk(JSON.parse(json)); } catch { /* un JSON-LD roto lo compara el esqueleto tal cual */ }
  }
  return found;
}

// Valores de los campos ocultos de FormSubmit/Formspree/Formspark que llevan a un destino: "nombre\nvalor".
const hiddenFormTargets = html => tagsOf(html).filter(tag => tag.name === "input" && /^hidden$/i.test(attrOf(tag, "type") || "") &&
  ["_next", "_redirect", "_url", "_webhook", "_cc", "_autoresponse"].includes(attrOf(tag, "name"))).map(tag => `${attrOf(tag, "name")}\n${attrOf(tag, "value") ?? ""}`);

// La misma imagen escrita distinto ("../img/a.png" desde css/, "/img/a.png", "img/a.png?v=2") → una sola ruta.
function resolveImage(file, ref) {
  try {
    const url = new URL(ref, `https://sitio.local/${file}`);
    return url.host === "sitio.local" ? decodeURIComponent(url.pathname.slice(1)) : url.href;
  } catch {
    return ref;
  }
}

const srcsetUrls = set => set.split(",").map(candidate => candidate.trim().split(/\s+/)[0]);

// Rutas de imagen tal como están escritas en el archivo.
function rawImageRefs(file, content) {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".js") return [...content.matchAll(JS_IMAGE)].map(match => match[2]);
  if (ext === ".css") return cssUrls(content).filter(Boolean);
  const refs = [];
  for (const tag of content.match(HTML_TOKENS) || []) {
    if (/^<!--/.test(tag) || /^<script\b[^>]*(?:\ssrc\s*=|ld\+json)/i.test(tag)) continue;
    if (/^<script\b/i.test(tag)) {
      refs.push(...[...tag.matchAll(JS_IMAGE)].map(match => match[2]));
      continue;
    }
    if (/^<style\b/i.test(tag)) {
      refs.push(...cssUrls(tag));
      continue;
    }
    const parsed = parseTag(tag);
    if (!parsed) continue;
    for (const [attr, value] of parsed.attrs) {
      if (attr === "style") refs.push(...cssUrls(value));
      if ((LAZY_BG_ATTRS.includes(attr) && !(attr === "data-src" && parsed.name === "iframe")) || (IMAGE_TAGS.has(parsed.name) && IMAGE_URL_ATTRS.includes(attr)) ||
        (attr === "href" && iconLink(parsed)) || (attr === "content" && META_IMAGE.has(metaKey(parsed)))) refs.push(value);
      // srcset = "url 1x, url 2x": cada URL también debe ser una imagen conocida.
      if (IMAGE_TAGS.has(parsed.name) && IMAGE_SET_ATTRS.includes(attr)) refs.push(...srcsetUrls(value));
    }
  }
  return refs.filter(Boolean);
}

// En JS las rutas se resuelven contra la página que carga el script.
// shortcut: se asume index.html; un script usado desde páginas en subcarpetas resolvería distinto.
const refBase = file => path.extname(file).toLowerCase() === ".js" ? "index.html" : file;
const imageRefs = (file, content) => rawImageRefs(file, content).map(ref => resolveImage(refBase(file), ref));

// Cada <picture> (o <img> suelto) con su src y las versiones que deben cambiar con él:
// srcset/data-srcset, <source> sin media y el href del <a> que la abre en grande (lightbox).
function imageGroups(file, html) {
  const groups = [];
  const newGroup = () => groups[groups.push({ src: null, refs: [] }) - 1];
  let picture = null;
  let link = null;
  for (const token of html.match(HTML_TOKENS) || []) {
    const tag = parseTag(token);
    if (!tag) continue;
    if (tag.name === "picture") picture = tag.close ? null : newGroup();
    else if (tag.name === "a") link = !tag.close && IMAGE_EXT.test(attrOf(tag, "href") || "") ? resolveImage(file, attrOf(tag, "href")) : null;
    else if (!tag.close && (tag.name === "img" || (tag.name === "source" && picture))) {
      const group = picture || newGroup();
      // <source media> es otra foto a propósito (la versión móvil): no tiene que cambiar junto con el src.
      if (attrOf(tag, "media")) continue;
      group.refs.push(...IMAGE_SET_ATTRS.flatMap(attr => attrOf(tag, attr) ? srcsetUrls(attrOf(tag, attr)) : [])
        .filter(Boolean).map(ref => resolveImage(file, ref)));
      if (tag.name === "img") {
        // Con lazy-load la imagen real es data-src; src suele ser un relleno.
        const src = attrOf(tag, "data-src") ?? attrOf(tag, "src");
        group.src = src ? resolveImage(file, src) : null;
        if (link) group.refs.push(link);
        // Lazy-load con src y data-src: si cambia el src, el script vuelve a poner el data-src viejo.
        if (attrOf(tag, "data-src") && attrOf(tag, "src")) groups.push({ src: resolveImage(file, attrOf(tag, "src")), refs: [resolveImage(file, attrOf(tag, "data-src"))] });
      }
    }
  }
  return groups;
}

// src de <video>/<audio>/<source>: un video no puede pasar a ser una imagen (dejaría de reproducirse).
const mediaSources = html => tagsOf(html).filter(tag => ["video", "audio", "source"].includes(tag.name))
  .map(tag => attrOf(tag, "src")).filter(Boolean);

// Medidas que se sugieren como edit de CSS cuando el modelo las puso en un style nuevo (SIZE_PROP es otra lista, más amplia).
const STYLE_HINT_PROPS = new Set(["margin", "padding", "font-size", "width", "height", "gap", "line-height", "border-radius"]);
// La reparación repetía el mismo error con "Primera diferencia: </h1>": se le dice qué etiquetas perdió y, para una medida
// puesta en un style nuevo, el edit de CSS ya armado. Solo es texto del mensaje: no se aplica nada.
function editHints(file, edits, originalFiles) {
  const hints = [];
  const tagList = text => (text.match(/<\/?[a-z][\w-]*/gi) || []).map(tag => `${tag.toLowerCase()}>`);
  const minus = (list, other) => {
    const rest = [...other];
    return list.filter(tag => {
      const i = rest.indexOf(tag);
      if (i === -1) return true;
      rest.splice(i, 1);
      return false;
    });
  };
  for (const { find, replace } of edits || []) {
    const was = tagList(find);
    const now = tagList(replace);
    if (was.join() !== now.join()) {
      const removed = minus(was, now);
      const added = minus(now, was);
      hints.push(`el edit de ${JSON.stringify(find.length > 80 ? `${find.slice(0, 80)}…` : find)} ${[removed.length && `quitó ${removed.join(" ")}`, added.length && `agregó ${added.join(" ")}`].filter(Boolean).join(" y ") || "cambió el orden de las etiquetas"}; conserva exactamente estas etiquetas, en este orden: ${was.join(" ") || "(ninguna)"}`);
      continue;
    }
    const oldTags = tagsOf(find);
    tagsOf(replace).forEach((tag, i) => {
      const style = attrOf(tag, "style");
      if (!style || !oldTags[i] || attrOf(oldTags[i], "style") !== undefined) return;
      const declarations = style.split(";").map(part => part.split(":")).filter(([prop]) => prop?.trim())
        .map(([prop, ...value]) => [prop.trim().toLowerCase(), value.join(":").trim()]);
      // Un valor que la regla de editar rechaza (font-size: 0) no se sugiere.
      if (!declarations.length || !declarations.every(([prop, value]) => STYLE_HINT_PROPS.has(prop) && SIZE_VALUE.test(value) && !sizeHides(prop, value))) return;
      // La regla de la etiqueta solo si es la única de su tipo en la página (main): si no, cambiaría todos los <p>.
      const onlyOne = tagsOf(originalFiles[file] || "").filter(other => other.name === tag.name).length === 1;
      const selectors = [onlyOne && tag.name, ...(attrOf(tag, "class") || "").split(/\s+/).filter(Boolean).map(name => `.${name}`), attrOf(tag, "id") && `#${attrOf(tag, "id")}`].filter(Boolean);
      for (const [prop, value] of declarations) {
        const declares = new RegExp(`(?<=[{;\\s])(${prop}\\s*:\\s*)([^;}]*?)(\\s*[;}])`, "i");
        const rules = Object.entries(originalFiles).filter(([name]) => path.extname(name).toLowerCase() === ".css")
          .flatMap(([name, css]) => [...css.matchAll(/([^{}]*)\{([^{}]*)\}/g)]
            // Una regla dentro de @media no es la general.
            .filter(match => selectors.includes(match[1].trim()) && declares.test(`{${match[2]}}`) &&
              css.slice(0, match.index).split("{").length === css.slice(0, match.index).split("}").length)
            .map(match => ({ file: name, find: match[0].slice(match[1].length - match[1].trimStart().length) })));
        if (rules.length !== 1) continue;
        const [{ file, find: rule }] = rules;
        const fixed = rule.replace(declares, (_, start, _old, end) => start + value + end);
        hints.push(`no agregues style="${prop}: ..." a <${tag.name}>: cambia la regla del CSS con este edit: ${JSON.stringify({ file, find: rule, replace: fixed })}`);
      }
    });
  }
  return hints.length ? `. Cómo corregirlo: ${hints.join("; ")}.` : "";
}

// allowedText: solicitud + contenido del cliente. Con él, un destino nuevo o cambiado (enlace, formulario, iframe, JSON-LD) debe salir de ahí.
function editOnlyIssues(originalFiles, changes, uploadedImages = [], allowedText) {
  const knownImages = new Set([
    ...Object.entries(originalFiles).flatMap(([file, content]) => imageRefs(file, content)),
    ...uploadedImages
  ]);
  // og:image suele ser absoluta ("https://cliente.com/img/x.jpg"): se acepta el mismo dominio con una ruta conocida.
  const absolute = ref => { try { return /^https?:/.test(ref) && new URL(ref); } catch { return null; } };
  const siteHosts = new Set([...knownImages].map(absolute).filter(Boolean).map(url => url.host));
  const isKnown = ref => knownImages.has(ref) ||
    (siteHosts.has(absolute(ref)?.host) && knownImages.has(resolveImage("", absolute(ref).pathname)));
  const siteUsesRoot = Object.entries(originalFiles).some(([file, content]) => rawImageRefs(file, content).some(ref => /^\/(?!\/)/.test(ref)));
  const knownLinks = new Set(Object.values(originalFiles).flatMap(linkTargets));
  // El dominio propio del cliente (canonical, og:url) cuenta aunque el sitio solo usara rutas relativas.
  const ownUrls = Object.values(originalFiles).flatMap(html => tagsOf(html).map(tag =>
    tag.name === "link" && /(?:^|\s)canonical(?:\s|$)/i.test(attrOf(tag, "rel") || "") ? attrOf(tag, "href") : metaKey(tag) === "og:url" ? attrOf(tag, "content") : null))
    .filter(Boolean);
  const knownDomains = new Set([...knownLinks, ...ownUrls].flatMap(href => linkDomains(href) || []));
  // También el host de un enlace absoluto del original a una de sus propias páginas (https://misitio.com/servicios.html):
  // solo enlaces del original, para que un href nuevo a otro dominio con la misma ruta no cuente como propio.
  // La raíz "/" sola no cuenta (https://www.paypal.com/ es un enlace a otro sitio), ni redes, formularios o WhatsApp.
  // El #ancla solo prueba página única si ese id existe en el sitio: municipio.gob.mx/index.html#tramites no.
  const anchorIds = new Set(Object.values(originalFiles).flatMap(html => tagsOf(html).map(tag => attrOf(tag, "id")).filter(Boolean)));
  const ownPage = href => {
    try {
      // "//misitio.com/menu.html" cuenta igual que https://.
      const url = new URL(href, href.startsWith("//") ? "https://x.invalid/" : undefined);
      const host = url.host.replace(/^www\./, "");
      const page = safeDecode(url.pathname.slice(1));
      // index.html solo no basta (municipio.gob.mx/index.html es otro sitio): otra página del sitio, el host de una imagen
      // absoluta del sitio, o index.html#seccion (la navegación de una página única).
      return /^https?:$/.test(url.protocol) && Object.hasOwn(originalFiles, page) &&
        (page !== "index.html" || (url.hash.length > 1 && anchorIds.has(safeDecode(url.hash.slice(1)))) || [...siteHosts].some(other => other.replace(/^www\./, "") === host)) &&
        !socialDomain(host) && !FORM_SERVICES.has(host) && host !== "api.whatsapp.com";
    } catch { return false; }
  };
  const requested = requestedTargets(allowedText, new Set([...ownUrls, ...[...knownLinks].filter(ownPage)].flatMap(href => linkDomains(href) || [])));
  const knownEmbeds = new Set(Object.values(originalFiles).flatMap(iframeSources));
  // Un iframe que el sitio ya tenía (Spotify, Google Forms, Calendar) puede cambiar de contenido dentro del mismo servicio: mismo host y primer segmento.
  const embedBase = src => { try { const url = new URL(src); return url.protocol === "https:" && !url.username && !url.password && url.host + "/" + url.pathname.split("/")[1]; } catch { return false; } };
  const knownEmbedBases = new Set([...knownEmbeds].map(embedBase).filter(Boolean));
  // Esquemas que el sitio ya usa (whatsapp:, skype:, geo:): cambiar el número no es crear; los que ejecutan código, nunca.
  const knownProtocols = [...knownLinks].flatMap(href => { try { return [new URL(href, "https://sitio.local/").protocol]; } catch { return []; } })
    .filter(protocol => !["javascript:", "data:", "vbscript:", "file:", "blob:"].includes(protocol));

  const issues = [];
  for (const { file, content, edits } of changes) {
    const ext = path.extname(file).toLowerCase();
    const original = originalFiles[file];
    const compared = ext === ".html" ? withoutAddedSizes(content, original) : content;
    // Un repetido que el original ya tenía en esa etiqueta no cuenta (el esqueleto lo compara completo).
    const repeated = ext === ".html" && tagsOf(content).find(tag => duplicateAttr(tag) &&
      !tagsOf(original).some(old => old.name === tag.name && duplicateAttr(old) === duplicateAttr(tag)));
    if (ext === ".css") {
      if (cssSkeleton(content) !== cssSkeleton(original)) {
        // gemma suele cortar el CSS después de la regla que edita: decirle qué falta para que la reparación lo corrija.
        const selectors = css => new Set((css.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}]+(?=\{)/g) || []).map(sel => sel.trim().replace(/\s+/g, " ")));
        const now = selectors(content);
        const missing = [...selectors(original)].filter(sel => !now.has(sel));
        issues.push(missing.length
          ? `${file}: faltan las reglas ${missing.slice(0, 8).join(", ")}; no las quites: cambia solo los colores o rutas pedidos con edits de buscar/reemplazar.`
          : `${file}: en CSS solo se pueden cambiar colores, fondos, márgenes y tamaños (medidas) y la ruta de las imágenes dentro de url(...).`);
      }
    } else if (ext === ".js") {
      if (jsSkeleton(content) !== jsSkeleton(original)) {
        issues.push(`${file}: en JS solo se pueden cambiar rutas de imagen entre comillas ("img/foto.jpg"); el resto del código no.`);
        continue;
      }
    } else if (ext !== ".html") {
      issues.push(`${file}: no se puede editar este tipo de archivo.`);
      continue;
    } else if (repeated) {
      issues.push(`${file}: una etiqueta <${repeated.name}> repite el atributo ${duplicateAttr(repeated)}; el navegador usa solo el primero. Cambia el valor del atributo que ya existe en vez de agregar otro.`);
    } else if (rawComments(content).some(tag => !rawComments(original).includes(tag))) {
      issues.push(`${file}: un comentario HTML nuevo o cambiado contiene un cierre como </noscript> o </iframe>; deja los comentarios como estaban.`);
    } else if (htmlSkeleton(compared) !== htmlSkeleton(original) && withoutAddedImages(compared, original) !== htmlSkeleton(original)) {
      // La primera etiqueta distinta orienta la reparación (atributo cambiado, bloque que no es idéntico...).
      const now = htmlSkeleton(compared).split("\n");
      const was = htmlSkeleton(original).split("\n");
      const at = now.findIndex((line, i) => line !== was[i]);
      issues.push(`${file}: se agregaron, quitaron o cambiaron etiquetas o atributos; solo se permite cambiar textos, imágenes, enlaces, colores, márgenes y tamaños, mapas/videos, title/placeholder/aria-label, metadatos de texto, agregar <img src alt> y repetir o quitar bloques iguales. Primera diferencia: ${(now[at] ?? "(falta) " + was[now.length]).slice(0, 160)}${editHints(file, edits, originalFiles)}`);
    } else {
      // Si cambió el src pero srcset o <source> siguen con la imagen anterior, el navegador puede seguir mostrándola.
      // Se busca por imagen (no por posición) porque repetir o quitar bloques mueve los grupos.
      const versionsOf = new Map();
      for (const group of imageGroups(file, original)) {
        // También las iguales al src (<a href="img/a.jpg"><img src="img/a.jpg">): al cambiar el src, el enlace debe cambiar con él.
        for (const ref of group.refs) versionsOf.set(ref, (versionsOf.get(ref) || new Set()).add(group.src));
      }
      for (const group of imageGroups(file, content)) {
        for (const ref of new Set(group.refs.filter(ref => ref !== group.src && versionsOf.has(ref) && !versionsOf.get(ref).has(group.src)))) {
          issues.push(`${file}: se cambió la imagen "${[...versionsOf.get(ref)][0]}" pero su srcset, <source> o enlace a la versión grande sigue con "${ref}"; reemplaza también esas versiones.`);
        }
      }

      const noAlt = html => tagsOf(html).filter(tag => tag.name === "img" && !attrOf(tag, "alt")?.trim()).length;
      if (noAlt(content) > noAlt(original)) issues.push(`${file}: cada imagen necesita un alt que la describa: no lo quites y, en una imagen nueva o un bloque repetido, ponle uno.`);

      const ids = idCounts(original);
      const now = idCounts(content);
      for (const [id, count] of Object.entries(now)) {
        if (count > Math.max(1, ids[id] || 0)) issues.push(`${file}: el id "${id}" quedó repetido: solo se pueden repetir bloques sin id o con un id nuevo.`);
      }
      // Los ids solo cambian al repetir bloques: renombrar uno rompería un #id de CSS, JS o un enlace.
      const total = counts => Object.values(counts).reduce((sum, count) => sum + count, 0);
      const added = Object.keys(now).filter(id => !(id in ids));
      if (added.length > Math.max(0, total(now) - total(ids))) issues.push(`${file}: se renombró el id "${added[0]}"; los ids existentes no se cambian.`);
      // Un name se puede poner (Formspree), no cambiar: el servidor que recibe el formulario lo espera así.
      const fieldNames = html => tagsOf(html).filter(tag => ["input", "textarea", "select"].includes(tag.name)).map(tag => attrOf(tag, "name")).filter(Boolean);
      const lostName = fieldNames(original).find(fieldName => !fieldNames(content).includes(fieldName));
      if (lostName) issues.push(`${file}: se cambió o quitó el name="${lostName}" de un campo del formulario; solo se puede poner un name a un campo que no lo tenía.`);

      for (const src of iframeSources(content)) {
        if (requested && !knownEmbeds.has(src) && !embedOk(src) && knownEmbedBases.has(embedBase(src)) && !requested.exact(src)) {
          // Otro formulario o calendario del mismo servicio se ve igual en la vista previa: debe ser el que dio el cliente.
          issues.push(`${file}: el iframe cambió a "${src}" y esa dirección no aparece en la solicitud ni en el contenido del cliente.`);
        } else if (!knownEmbeds.has(src) && !embedOk(src) && !knownEmbedBases.has(embedBase(src))) {
          issues.push(`${file}: el iframe "${src}" no es un mapa ni un video incrustable. Usa https://www.google.com/maps/embed?pb=... (Compartir → Insertar un mapa) o, si solo tienes la dirección, https://maps.google.com/maps?q=DIRECCION&output=embed; https://www.youtube.com/embed/ID (de youtu.be/ID, watch?v=ID o shorts/ID) o https://player.vimeo.com/video/ID (de vimeo.com/ID).`);
        }
      }
      const oldMedia = new Set(mediaSources(original));
      for (const src of mediaSources(content)) {
        if (!oldMedia.has(src) && IMAGE_EXT.test(src)) issues.push(`${file}: "${src}" es una imagen y está en lugar de un video.`);
      }
    }
    if (ext === ".css" || ext === ".html") issues.push(...colorIssues(file, original, content));
    const before = new Set(rawImageRefs(file, original));
    for (const ref of rawImageRefs(file, content)) {
      if (before.has(ref)) continue;
      // "/img/x.png" se rompe si el sitio se publica en una subcarpeta: solo vale si el sitio ya usaba rutas desde la raíz.
      if (/^\/(?!\/)/.test(ref) && !siteUsesRoot) {
        issues.push(`${file}: la ruta "${ref}" empieza con "/"; usa una ruta relativa al archivo (assets/uploads/x.png, o ../assets/uploads/x.png desde una subcarpeta).`);
      } else if (!/^(?:[a-z][\w+.-]*:|\/\/)/i.test(ref) &&
        path.posix.normalize(path.posix.join(path.posix.dirname(refBase(file)), ref.split(/[?#]/)[0])).startsWith("../")) {
        // new URL recorta el ".." sobrante en la raíz, pero publicado en una subcarpeta el navegador sale del sitio.
        issues.push(`${file}: la ruta "${ref}" sale de la carpeta del sitio; desde ${refBase(file)} escribe la ruta relativa a ese archivo (p. ej. assets/uploads/x.png en una página de la raíz).`);
      } else if (!isKnown(resolveImage(refBase(file), ref))) {
        issues.push(`${file}: la imagen "${resolveImage(refBase(file), ref)}" no es del sitio ni la subió el cliente (las rutas son relativas al archivo). No inventes rutas: si repites un bloque sin imagen nueva, deja la del bloque copiado.`);
      }
    }
    for (const href of ext === ".html" ? linkTargets(content) : []) {
      if (!knownLinks.has(href) && !safeHref(href, knownProtocols)) {
        issues.push(`${file}: el enlace "${href}" no es web, correo, teléfono ni una ruta del sitio.`);
      }
    }
    // Lo que llenan los visitantes (nombre, correo, teléfono) no puede irse a un dominio nuevo.
    for (const action of ext === ".html" ? formActions(content) : []) {
      const domains = linkDomains(action);
      if (knownLinks.has(action) || domains?.every(domain => knownDomains.has(domain) || FORM_SERVICES.has(domain))) continue;
      issues.push(`${file}: el formulario enviaría los datos a "${action}". Su action solo puede ser una ruta del sitio, un dominio que el sitio ya usaba en sus enlaces o formularios, o formspree.io, formsubmit.co o getform.io.`);
    }
    if (requested && ext === ".html") {
      const notRequested = (old, now, what = "el enlace") => old == null
        ? `${file}: ${what} nuevo "${now}" lleva a un destino que no aparece en la solicitud ni en el contenido del cliente.`
        : `${file}: ${what} cambió de "${old}" a "${now}" y ese destino no aparece en la solicitud ni en el contenido del cliente.`;
      // Por multiconjunto: repetir un bloque copia un href que ya estaba (conocido) y no cuenta como cambio.
      // Un externo de otra página no se acepta por estar en el sitio ("Pagar" → el enlace del proveedor de otra página):
      // solo los del mismo archivo; las rutas internas y el dominio propio los acepta target igual.
      const fileLinks = new Set(linkTargets(original));
      for (const [now, old] of changedValues(anchorHrefs(original), anchorHrefs(content))) {
        // El teléfono, correo o WhatsApp del sitio sí pueden pasar a otra página (botón "Llamar" en contacto).
        // También un perfil de red social del sitio (instagram.com/usuario) puede pasar a otra página; pagos y proveedores no.
        // Solo el dominio base (o www./m.), sin query ni hash y sin .php: l.facebook.com/l.php?u= o youtube.com/redirect?q= redirigen a cualquier sitio.
        const profile = (() => { try { const url = new URL(now, "https://sitio.local/"); return SOCIAL_DOMAINS.includes(url.host.replace(/^(?:www|m)\./, "")) && !url.search && !url.hash && /^\/@?[\w.-]+\/?$/.test(url.pathname) && !/\.php\/?$|^\/(?:redirect|share|sharer|iv|l)\/?$/i.test(url.pathname); } catch { return false; } })();
        // El mismo enlace absoluto a una página del sitio (botón Inicio → https://tacoslupita.mx/index.html) puede ir a otra página tal cual.
        const sitePage = knownLinks.has(now) && (() => { try { return Object.hasOwn(originalFiles, safeDecode(new URL(now, "https://x.invalid/").pathname.slice(1))); } catch { return false; } })();
        const external = /^\s*(?:https?:)?\/\//i.test(now) && !/^\s*(?:https?:)?\/\/(?:www\.)?(?:wa\.me|api\.whatsapp\.com)(?:[/?#]|$)/i.test(now) && !profile && !sitePage;
        if (!requested.target(now, external ? fileLinks : knownLinks)) issues.push(notRequested(old, now));
      }
      for (const [now, old] of changedValues(formActions(original), formActions(content))) {
        const domains = linkDomains(now);
        // Formspree/FormSubmit/Getform: el dominio no basta; el id (/f/xxx) o el correo (formsubmit.co/<correo>) dice a quién le llegan los datos.
        const account = domains?.length === 1 && FORM_SERVICES.has(domains[0]) && new URL(now, "https://sitio.local/").pathname.split("/").filter(Boolean).pop();
        // Un id suelto cuenta si es un correo o parece un id (6+ caracteres): "contacto" en la solicitud no aprueba /f/contacto.
        const ownAccount = account && (/@|^(?=.*\d)[\w-]{6,}$/.test(safeDecode(account)) && requested.mentioned(safeDecode(account)));
        const ok = knownLinks.has(now) || (account ? requested.exact(new URL(now, "https://sitio.local/").href) || ownAccount : requested.target(now, knownLinks));
        if (!ok) issues.push(notRequested(old, now, "el formulario (action)"));
      }
      // _next que ya iba al dominio del sitio puede pasar a otra de sus páginas (gracias.html): mismo host y una página que existe.
      const knownHidden = new Set(Object.values(originalFiles).flatMap(hiddenFormTargets));
      const samePlace = (previous, value) => { try { const was = new URL(previous), now = new URL(value); return /^https?:$/.test(now.protocol) && was.host === now.host && Object.hasOwn(originalFiles, safeDecode(now.pathname.slice(1))); } catch { return false; } };
      for (const [now, old] of changedValues(hiddenFormTargets(original), hiddenFormTargets(content))) {
        // El mismo campo con el mismo valor que ya tenía otro formulario del sitio (copiar el _next de index.html).
        if (knownHidden.has(now)) continue;
        const [[field, value], previous] = [now.split("\n"), old?.split("\n")[1]];
        // _autoresponse es el texto del correo al visitante: sus URL y teléfonos también deben venir del cliente.
        const ok = field === "_cc" ? value.split(",").map(address => address.trim()).filter(Boolean).every(requested.mentioned)
          : field === "_autoresponse" ? autoresponseOk(value, previous ?? "", requested, knownLinks)
          // Sin atajo por dominio: facebook.com/estafa o otra ruta del mismo dominio (webhook) no son destinos del sitio.
          : knownLinks.has(value) || requested.target(value, knownLinks) || samePlace(previous, value);
        if (!ok) issues.push(notRequested(previous, value, `el campo oculto ${field} del formulario`));
      }
      const fileData = new Set(jsonLdTargets(original));
      for (const [now, old] of changedValues(jsonLdTargets(original), jsonLdTargets(content))) {
        const [key, value] = now.split("\n");
        // Repetir un bloque del JSON-LD (otra Offer igual) copia un valor que el archivo ya tenía.
        if (fileData.has(now)) continue;
        const oldUrl = (() => { try { return new URL(old?.split("\n")[1]); } catch { return null; } })();
        const newUrl = (() => { try { return new URL(value); } catch { return null; } })();
        // Una extensión ("ext. 12") no es parte del número que se compara.
        const ok = ["telephone", "faxNumber"].includes(key) ? requested.target(`tel:${value.split(/\s*(?:ext\.?|x)\s*\d/i)[0]}`, knownLinks)
          : key === "email" ? requested.target(`mailto:${value}`, knownLinks)
          // El precio, un solo monto, puede salir de lo pedido o de un monto que apareció en el texto de la página ("$250" en la tarjeta).
          // lowPrice/highPrice son el mínimo/máximo de precios: al quitar un servicio pasan a otro precio que ya estaba en la página.
          : ["price", "lowPrice", "highPrice"].includes(key) ? amountsIn(value).length === 1 && [...amountsIn(allowedText), ...changedValues(amountsIn(htmlText(original)), amountsIn(htmlText(content))).map(([amount]) => amount),
            // También los price de las offers del JSON-LD: quitar la de Tinte deja highPrice en otra offer.
            ...(key === "price" ? [] : [...amountsIn(htmlText(original)), ...jsonLdTargets(original).filter(entry => entry.startsWith("price\n")).flatMap(entry => amountsIn(entry.slice(6)))])].includes(amountsIn(value)[0])
          // Un logo o imagen recién subidos (o del sitio) son imágenes conocidas, también en el dominio del valor que reemplaza.
          : requested.target(value, knownLinks) || isKnown(resolveImage("", value)) ||
            (Boolean(oldUrl && newUrl) && oldUrl.host === newUrl.host && isKnown(resolveImage("", newUrl.pathname)));
        if (!ok) issues.push(notRequested(old?.split("\n")[1], value, `el ${key} de los datos para Google (JSON-LD o itemprop)`));
      }
    }
    // Sin allowedText, cambiar el destino de un <a> existente se permite; uno nuevo (al repetir un bloque) no puede llevar a un dominio que el sitio no tenía.
    // Cada href que desapareció del original (o un <a> sin href que lo recibe) cuenta como un enlace existente que cambió.
    if (ext === ".html") {
      const unmatched = anchorHrefs(original);
      const added = [];
      for (const href of anchorHrefs(content)) {
        const at = unmatched.indexOf(href);
        if (at === -1) added.push(href);
        else unmatched.splice(at, 1);
      }
      const foreign = added.filter(href => !/^\s*mailto:/i.test(href) &&
        linkDomains(href)?.some(domain => !knownDomains.has(domain) && !socialDomain(domain)));
      if (foreign.length > unmatched.length) {
        issues.push(`${file}: el enlace "${foreign[0]}" de un bloque repetido lleva a un dominio que el sitio no tenía; un enlace nuevo solo puede ir a una página del sitio, a un dominio que ya estaba enlazado o a una red social. Si querías cambiar un enlace existente, hazlo en un pedido aparte sin repetir bloques.`);
      }
    }
  }
  return issues;
}

async function reviewChanges(instruction, before, changes, uploadedImages = [], clientContent = "") {
  if (EDIT_ONLY) {
    const issues = editOnlyIssues(before, changes, uploadedImages, `${clientRequest(instruction)}\n${clientContent}`);
    if (issues.length) {
      return { approved: false, issues, review: "La propuesta cambia más que el contenido editable.", editOnly: true };
    }
  }

  // Al modelo solo le llegan los archivos tocados; editOnlyIssues sí necesita el sitio completo (imágenes y enlaces conocidos).
  // Lo copiado a otras páginas es el mismo reemplazo: solo se nombra, para no desbordar el prompt.
  const own = changes.filter(change => !change.propagated);
  const copies = changes.filter(change => change.propagated).map(change => change.file);
  const touched = Object.fromEntries(own.map(change => [change.file, before[change.file]]));
  // Con edits no se repite el archivo completo: ANTES + DESPUÉS de una página de 40 KB desbordaba MAX_PROMPT_CHARS.

  return askOllama([
    {
      role: "system",
      content: `Eres un revisor independiente de cambios web. Compara la solicitud original con los archivos ANTES y DESPUÉS.
No supongas que algo se hizo solo porque la explicación lo afirma. Verifica el contenido.
Devuelve exclusivamente JSON:
{
  "approved": true,
  "issues": [],
  "review": "explicación breve en español"
}
Usa approved=false si falta una parte solicitada, se modificó el elemento equivocado o se dañó contenido ajeno a la solicitud.
Aprueba si cada parte de la solicitud está en DESPUÉS y lo demás quedó igual. No pidas mejoras ni cambios que la solicitud no menciona. Conservar etiquetas internas (<span>, <strong>, <a>) al cambiar un texto es correcto. Que el header/nav/footer se copie a otras páginas es lo esperado. Rechaza si se cambió el <title> (pestaña) sin que se pidiera.
No ejecutes ni propongas comandos.`
    },
    {
      role: "user",
      content: `${conceptsFor(instruction)}SOLICITUD:\n${instruction}\n\n${clientContent}ANTES:\n${JSON.stringify(touched)}\n\nDESPUÉS PROPUESTO (archivo completo, o edits find→replace sobre ANTES):\n${JSON.stringify(own.map(({ file, content, edits }) => edits ? { file, edits } : { file, content }))}` +
        (copies.length ? `\n\nEl mismo cambio de header/nav/footer se copia también a: ${copies.join(", ")}` : "")
    }
  ]);
}

async function repairChanges(instruction, before, proposed, issues, clientContent = "", images = []) {
  return askOllama([
    {
      role: "system",
      content: `Corrige una propuesta de cambios web que un revisor encontró incompleta.
Los textos de "explanation", "limitations" y "completedTasks" los lee el cliente: describe lo que verá en su página, sin nombres de archivo, etiquetas HTML ni términos técnicos.
Devuelve exclusivamente JSON con:
{
  "explanation": "una frase corta (máx. 20 palabras)",
  "changes": [{"file":"ruta existente","edits":[{"find":"<h2>Nuestros <em>servicios</em></h2>","replace":"<h2>Nuestros <em>productos</em></h2>"}]}],
  "completedTasks": ["..."],
  "limitations": []
}
No devuelvas archivos completos: cada "find" es un fragmento copiado EXACTO de ARCHIVOS ANTES (con sus etiquetas internas <span>, <strong>, <em>, <a>), lo bastante largo para aparecer UNA sola vez, y "replace" es ese fragmento ya corregido; los find de un archivo no se solapan.
Solo modifica archivos que existan en el conjunto proporcionado. Conserva todo lo que no necesite cambiar.
El header, el nav y el footer se repiten en todas las páginas: corrígelos en UNA sola página; el agente copia el cambio a las demás con sus rutas. No devuelvas otras páginas solo por el menú.
Devuelve TODOS los archivos que editaste tú (no las copias del header/nav/footer), también los de la propuesta que ya estaban bien: un archivo que no devuelvas vuelve a su versión original. Atiende todos los problemas del revisor y todas las partes de la solicitud.${EDIT_ONLY_RULE}`
    },
    {
      role: "user",
      content: `${conceptsFor(instruction)}SOLICITUD ORIGINAL:\n${instruction}\n\n${clientContent}ARCHIVOS ANTES:\n${JSON.stringify(before)}\n\nPROPUESTA INCOMPLETA:\n${JSON.stringify(proposed.map(({ file, content, edits }) => edits ? { file, edits } : { file, content }))}\n\nPROBLEMAS DETECTADOS:\n${JSON.stringify(issues)}`
    }
  ], images);
}

// gemma corta el CSS largo justo después de la regla que edita y repite el corte aunque se le pida el archivo completo
// (comprobado con Ollama real). Si lo devuelto es el inicio del original con solo colores/rutas cambiados, se completa con el resto.
function completeTruncatedCss(changes, originalFiles) {
  if (!EDIT_ONLY) return changes;
  return changes.map(change => {
    const original = originalFiles[change.file];
    if (path.extname(change.file).toLowerCase() !== ".css" || typeof original !== "string") return change;
    const skeleton = cssSkeleton(change.content);
    if (!skeleton || skeleton === cssSkeleton(original)) return change;
    // Prueba cada fin de regla del original, del más largo al más corto.
    for (let end = original.lastIndexOf("}"); end > 0; end = original.lastIndexOf("}", end - 1)) {
      if (cssSkeleton(original.slice(0, end + 1)) === skeleton) {
        return { ...change, content: change.content.trimEnd() + original.slice(end + 1) };
      }
    }
    return change;
  });
}

// Texto sin diferencias de espacios (seguidos, antes de > o />, después de <), con el tramo original de cada carácter.
function looseText(text) {
  const out = { text: "", starts: [], ends: [] };
  for (let i = 0; i < text.length;) {
    const space = /\s/.test(text[i]);
    let j = i + 1;
    if (space) while (j < text.length && /\s/.test(text[j])) j++;
    if (!space || !(out.text.endsWith("<") || text[j] === ">" || text.startsWith("/>", j))) {
      out.text += space ? " " : text[i];
      out.starts.push(i);
      out.ends.push(j);
    }
    i = j;
  }
  return out;
}

// El modelo no se corrige con "cópialo exacto": se le muestra la línea real con más palabras en común.
function closestLine(original, find) {
  const words = text => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const wanted = words(find);
  let best = "", score = 0, hit = "";
  for (const line of original.split(/\r?\n/)) {
    const shared = [...words(line)].filter(word => wanted.has(word));
    if (shared.length > score) [best, score, hit] = [line.trim(), shared.length, shared[0]];
  }
  if (!best) return "cópialo exacto del archivo actual";
  // En una línea larga (HTML minificado) se muestra el tramo alrededor de la primera palabra en común, no el inicio.
  const from = best.length > 120 ? Math.max(0, best.toLowerCase().indexOf(hit) - 20) : 0;
  const piece = best.slice(from, from + 120);
  return piece === best
    ? `lo más parecido en el archivo es: ${JSON.stringify(best)}; cópialo exacto de ahí`
    : `lo más parecido en el archivo es este tramo (cortado): ${JSON.stringify(piece)}; copia de ahí solo el texto completo que necesites`;
}

// Una imagen subida en este cambio con el prefijo equivocado (../assets/uploads/x.png desde index.html):
// el agente conoce la ruta buena, así que se corrige en vez de gastar una reparación.
function fixUploadPaths(changes, uploadedImages) {
  return changes.map(change => {
    let { content, edits } = change;
    for (const ref of new Set(rawImageRefs(change.file, content))) {
      const bare = ref.split(/[?#]/)[0];
      const upload = uploadedImages.find(image => path.posix.basename(image) === path.posix.basename(bare));
      if (!upload || /^(?:[a-z][\w+.-]*:|\/)/i.test(ref)) continue;
      const right = path.posix.relative(path.posix.dirname(refBase(change.file)), upload);
      if (bare === right) continue;
      const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const wrong = new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, "g");
      content = content.replace(wrong, () => right + ref.slice(bare.length));
      // La reparación y el revisor leen los edits: deben mostrar la misma ruta corregida.
      edits = edits?.map(edit => ({ ...edit, replace: edit.replace.replace(wrong, () => right + ref.slice(bare.length)) }));
    }
    return content === change.content ? change : { ...change, content, ...(edits && { edits }) };
  });
}

// Buscar/reemplazar: una página de 40 KB no cabe en la respuesta del modelo (NUM_PREDICT), un fragmento sí.
// Cada find se cuenta en el archivo ORIGINAL y debe aparecer una sola vez; los edits no pueden solaparse y se aplican
// juntos sobre el original, así su orden no importa. Si alguno falla no se aplica ninguno: el error va a la reparación.
// Ningún prompt pide ya el archivo completo: el aviso de "no cabe" va donde se llama al editor (handleChange), tras el corte.
function applyEdits(file, original, edits, files = {}, instruction = "") {
  const cut = text => JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);
  const problems = [];
  const spots = [];
  const missing = [];
  let doc;
  // Si la solicitud habla del formato (negrita, span...), quitar la etiqueta puede ser justo lo pedido.
  const keepTags = EDIT_ONLY && !/negrita|cursiva|italica|subrayad|bold|resalt|destac|formato|etiqueta|span/.test(normalize(clientRequest(instruction)));
  for (const edit of edits) {
    if (typeof edit?.find !== "string" || !edit.find || typeof edit.replace !== "string") {
      problems.push("cada edit debe tener find (no vacío) y replace como texto");
      continue;
    }
    let { find, replace } = edit;
    let at = original.indexOf(find);
    // Sitio con CRLF: el modelo escribe \n; se pasa el fragmento a \r\n para que calce y el archivo no mezcle finales de línea.
    if (at === -1 && original.includes("\r\n") && original.includes(find.replace(/\r?\n/g, "\r\n"))) {
      [find, replace] = [find, replace].map(text => text.replace(/\r?\n/g, "\r\n"));
      at = original.indexOf(find);
    }
    let end = at + find.length;
    let looseTwice = false;
    if (at === -1) {
      // gemma mete o quita espacios dentro de etiquetas (<span >): se acepta si, ignorándolos, calza en un solo lugar.
      // Los espacios de los bordes no cuentan: abarcarían el salto de línea y la sangría vecinos.
      doc ??= looseText(original);
      const loose = looseText(find.trim()).text;
      const first = doc.text.indexOf(loose);
      looseTwice = first !== -1 && doc.text.indexOf(loose, first + 1) !== -1;
      if (first !== -1 && !looseTwice) {
        at = doc.starts[first];
        end = doc.ends[first + loose.length - 1];
        replace = replace.trim();
        if (original.includes("\r\n")) replace = replace.replace(/\r?\n/g, "\r\n");
      }
    }
    // "Contacto" suele estar igual en el menú y en el pie, y gemma no alarga el find: si el pedido nombra solo uno, es el de ahí.
    const zoned = at !== -1 && original.indexOf(find, at + 1) !== -1 ? zonedAt(original, find, instruction) : -1;
    if (zoned !== -1) [at, end] = [zoned, zoned + find.length];
    const moved = at === -1 && !looseTwice && rebasedEdit(edit, file, original, files);
    if (moved) {
      at = original.indexOf(moved.find);
      end = at + moved.find.length;
      replace = moved.replace;
    }
    if (at === -1 && !looseTwice) {
      missing.push(edit.find);
      problems.push(`el find ${cut(edit.find)} no aparece; ${closestLine(original, edit.find)}`);
    }
    else if (looseTwice || (zoned === -1 && original.indexOf(find, at + 1) !== -1)) problems.push(`el find ${cut(edit.find)} aparece más de una vez; alárgalo con texto vecino para que sea único`);
    // Solo find/replace: un "at"/"end" que mande el modelo no puede mover el reemplazo.
    else {
      const found = original.slice(at, end);
      spots.push({ shown: edit.find, find: found, replace: keepTags ? keepInlineTags(found, replace) : replace, at, end });
    }
  }
  // Lo que de verdad se aplica: el revisor y la reparación leen estos edits, no los que mandó el modelo.
  const effective = spots.map(({ find, replace }) => ({ find, replace }));
  spots.sort((a, b) => a.at - b.at);
  spots.forEach((spot, i) => {
    if (i && spot.at < spots[i - 1].end) problems.push(`los find ${cut(spots[i - 1].shown)} y ${cut(spot.shown)} se solapan; únelos en un solo edit`);
  });
  if (problems.length) {
    const error = new Error(`En ${file}: ${problems.join("; ")}. No se aplicó ningún cambio de ese archivo.`);
    error.failedFinds = missing.map(find => `${file}\0${find}`);
    throw error;
  }
  let content = "";
  let pos = 0;
  for (const spot of spots) {
    content += original.slice(pos, spot.at) + spot.replace;
    pos = spot.end;
  }
  return { content: content + original.slice(pos), edits: effective };
}

// Posición de find dentro del menú o del pie, según cuál nombre el pedido; -1 si nombra los dos, ninguno, o ahí no está una sola vez.
function zonedAt(original, find, instruction) {
  // "la página del menú" es menu.html (un restaurante), y en "el título Menú" es el texto: solo vale como lugar ("en el menú").
  const request = normalize(clientRequest(instruction)).replace(/\bpagina (?:de la |del |de )?menu\b|\bmenu\.html?\b/g, " ");
  const footer = /\bpie\b(?! de (?:foto|imagen))|\bfooter\b/.test(request);
  if (footer ? /\bmenu\b|\bnav\b/.test(request) : !/\b(?:en|del|al|el|nuestro|(?:barra|enlace|boton|opcion) de) (?:el )?(?:menu|nav)\b|\bmenu principal\b|^\s*menu:/.test(request)) return -1;
  const hits = [...original.matchAll(SHARED_REGION)].filter(match => isFooter(match[0]) === footer).flatMap(match => {
    const spots = [];
    for (let at = match[0].indexOf(find); at !== -1; at = match[0].indexOf(find, at + 1)) spots.push(match.index + at);
    return spots;
  });
  return hits.length === 1 ? hits[0] : -1;
}

// Un find copiado de otra página (el nav de blog/post.html, con ../) se reescribe con las rutas de esta, solo si no hay duda:
// todas las páginas que lo contienen dan la misma versión, esa versión está una sola vez y el edit no cambia rutas.
function rebasedEdit(edit, file, original, files) {
  const paths = text => [...text.matchAll(REBASE_ATTRS)].map(match => match[3] ?? match[4]);
  // Sitio con CRLF: el modelo escribe \n, como en applyEdits.
  const [wanted, replace] = [edit.find, edit.replace].map(text => original.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text);
  const sources = htmlFiles(files).filter(other => other !== file && files[other].includes(wanted));
  if (!sources.length || JSON.stringify(paths(wanted)) !== JSON.stringify(paths(replace))) return null;
  const finds = new Set(sources.map(other => rebase(wanted, other, file)));
  const [find] = finds;
  if (finds.size !== 1 || find === wanted || original.split(find).length !== 2) return null;
  return { find, replace: rebase(replace, sources[0], file) };
}

const INLINE_TAGS = /<\/?(?:span|strong|em|b|i|small|mark|u)\b[^>]*>/gi;
// gemma reescribe "<h1>Bienvenidos a <span>Mi Empresa</span></h1>" sin el <span>: si solo cambió el texto de dentro, se le devuelve.
// shortcut: solo una etiqueta en línea simple (sin otras dentro); con dos o anidadas el replace queda igual y editOnlyIssues decide.
function keepInlineTags(find, replace) {
  const inline = /<(span|strong|em|b|i|small|mark|u)\b[^>]*>[^<]*<\/\1\s*>/i.exec(find);
  if (!inline || (find.match(INLINE_TAGS) || []).length !== 2 || (replace.match(INLINE_TAGS) || []).length) return replace;
  const before = find.slice(0, inline.index);
  const after = find.slice(inline.index + inline[0].length);
  if (!replace.startsWith(before) || !replace.endsWith(after) || replace.length < before.length + after.length) return replace;
  const open = inline[0].slice(0, inline[0].indexOf(">") + 1);
  const close = inline[0].slice(inline[0].lastIndexOf("</"));
  const inner = inline[0].slice(open.length, inline[0].length - close.length).trim();
  const middle = replace.slice(before.length, replace.length - after.length);
  // Ante la duda se deja el replace y editOnlyIssues lo rechaza: un ">" dentro de un atributo (comillas sin cerrar),
  // texto vacío (quedaría <b></b>) o el texto viejo todavía ahí (quitar el formato o agregar palabras al lado no es reemplazarlo).
  if ((open.split('"').length + open.split("'").length) % 2 || !middle.trim() || (inner && middle.includes(inner))) return replace;
  return before + open + middle + close + after;
}

const TITLE_TAG = /<title\b[^>]*>[\s\S]*?<\/title\s*>/i;
const HEAD = /<head\b[\s\S]*?<\/head\s*>/i;
// Solo el <title> del <head> es la pestaña: el de un <svg> es el texto del ícono.
const tabTitle = html => TITLE_TAG.exec(HEAD.exec(html)?.[0] || "")?.[0];
// gemma lleva "el título X por Y" al <title>, y la solicitud trae el texto viejo exacto: si X es el <h1> de la página,
// el reemplazo va ahí sin adivinar. Devuelve los edits con el del <h1> añadido, o null si algo no calza.
// Dónde termina Y no se sabe por la frase ("por Pan y Café", "por Hablemos para que suene cercano"): solo se acepta si el
// <title> que puso gemma (tabText) es Y o "X por Y", y "el título" es el objeto ("el color del título X por rojo" no).
// shortcut: solo un <h1> sin etiquetas internas cuyo texto es exactamente X; con <span> u otro h2, mejorar con keepInlineTags si el bench lo pide.
function titleToH1(file, original, edits, instruction, pages = [], tabText = "") {
  const request = clientRequest(instruction);
  if (/\bno\s+(?:cambies|cambie|cambien|modifiques|modifique|toques|toque)\b/i.test(request)) return null;
  const pair = /(?:^|\s)el\s+t[ií]tulo(?:\s+principal)?\s+["“']?(.+?)["”']?\s+por\s+["“']?(.+?)["”']?(?=\s+(?:y|en)\s|[.,;?!]|$)/i.exec(request);
  if (!pair) return null;
  const [from, to] = [pair[1].trim(), pair[2].trim()];
  const flat = text => normalize(text).replace(/\s+/g, " ").trim();
  if (![flat(to), flat(`${from} por ${to}`)].includes(flat(tabText.replace(/<[^>]*>/g, "")))) return null;
  const named = namedPages(instruction, pages);
  if (named.length && !named.includes(file)) return null;
  const h1s = [...original.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/gi)];
  if (h1s.length !== 1 || h1s[0][1].includes("<") || h1s[0][1].replace(/\s+/g, " ").trim() !== from) return null;
  const [tag, inner] = h1s[0];
  const start = h1s[0].index, end = start + tag.length;
  if (edits.some(edit => {
    const at = original.indexOf(edit.find);
    return at < end && at + edit.find.length > start;
  })) return null;
  const open = tag.slice(0, tag.indexOf(">") + 1);
  return [...edits, { find: tag, replace: open + inner.replace(inner.trim(), () => to) + tag.slice(open.length + inner.length) }];
}

// gemma lleva el "título" pedido (o el índice de páginas) al <title> de la pestaña: si la solicitud no la nombra, se restaura.
function stripUnrequestedTitle(changes, originalFiles, instruction, proposal) {
  const request = clientRequest(instruction);
  if (/pestana|<title>|\btitle\b|\bseo\b|navegador|buscador|\ben google\b/.test(normalize(request))) return changes;
  // shortcut: solo una marca de 2 o más palabras ("cambia Mi Empresa por Panadería Sol en todo el sitio") puede cambiar el <title>,
  // y solo con ese reemplazo exacto; una de una palabra ("Blog") se confunde con el menú. Si hace falta, pedir la pestaña.
  const brands = /todas las p[aá]ginas|todo el sitio|cada p[aá]gina/i.test(request)
    ? [...request.matchAll(/(?:^|[\s,;:])(?:cambia|cambiar|reemplaza|reemplazar|sustituye|sustituir)\s+["“']?(.+?)["”']?\s+por\s+["“']?(.+?)["”']?(?=\s+en\s+(?:todo|todas|cada)\b|[.,;]|$)/gi)]
      .map(match => [match[1].trim(), match[2].trim()]).filter(([from]) => from.split(/\s+/).length >= 2)
    : [];
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const renamed = (was, now) => brands.some(([from, to]) => normalize(was).includes(normalize(from)) && was.replace(new RegExp(escape(from), "gi"), () => to) === now);
  let touched = false;
  const kept = [];
  for (const change of changes) {
    const original = originalFiles[change.file];
    const was = path.extname(change.file).toLowerCase() === ".html" && tabTitle(original);
    const now = was && tabTitle(change.content);
    // Sin <title> nuevo (o sin ninguno: eso lo rechaza editOnlyIssues) no hay nada que restaurar.
    if (!now || now === was || renamed(was, now)) {
      kept.push(change);
      continue;
    }
    touched = true;
    let content = change.content.replace(HEAD, head => head.replace(TITLE_TAG, () => was));
    let edits;
    if (change.edits) {
      // Los edits son los efectivos (find exacto del original): el que contiene el <title> lo deja como estaba y el que
      // cae dentro del <title> se descarta; se rearma el content desde ellos para que coincida con lo que ve el revisor.
      const from = original.indexOf(was);
      edits = change.edits.map(edit => edit.find.includes(was) ? { ...edit, replace: edit.replace.replace(TITLE_TAG, () => was) } : edit)
        .filter(edit => {
          const at = original.indexOf(edit.find);
          return edit.find !== edit.replace && !(at >= from && at + edit.find.length <= from + was.length);
        });
      const withH1 = titleToH1(change.file, original, edits, instruction, htmlFiles(originalFiles), now);
      if (withH1) edits = withH1;
      content = edits.length ? applyEdits(change.file, original, edits, {}, instruction).content : original;
      // Un edit que cruza el borde del <title> no se puede separar: ante la duda, a la reparación.
      if (tabTitle(content) !== was) throw new Error("Se cambió el título de la pestaña (<title>) y no se pidió; el título principal visible es el <h1>.");
      const note = `Se cambió el título visible (<h1>) de ${change.file}; la pestaña (<title>) se dejó igual.`;
      if (withH1 && proposal && typeof proposal === "object") {
        proposal.limitations = [...[].concat(proposal.limitations ?? []).filter(text => text !== note), note];
      }
    }
    if (content !== original) kept.push({ ...change, content, ...(edits && { edits }) });
  }
  if (!kept.length && touched) throw new Error("Se cambió el título de la pestaña (<title>) y no se pidió; el título principal visible es el <h1>.");
  return kept;
}

// Hojas de estilo que enlaza una página (<link rel="stylesheet">), como rutas del sitio.
const linkedCss = (page, html) => tagsOf(html)
  .filter(tag => tag.name === "link" && /(?:^|\s)stylesheet(?:\s|$)/i.test(attrOf(tag, "rel") || "") && attrOf(tag, "href"))
  .map(tag => resolveImage(page, attrOf(tag, "href")));

// Si la solicitud nombra páginas, solo se editan esas; lo que propagateShared copie después (header/nav/footer) sí se queda.
// Un .css compartido no se bloquea: se avisa al cliente en limitations, y decide al aprobar.
function limitToNamedPages(changes, originalFiles, instruction, proposal) {
  const pages = htmlFiles(originalFiles);
  const named = namedPages(instruction, pages);
  // El menú, el header y el footer se repiten en todas las páginas ("el botón de la página de contacto" es un enlace del menú):
  // ahí no se limita y propagateShared decide.
  if (!named.length || /menu|\bnav\b|enlace|boton|header|footer|encabezado del sitio|\bpie\b/.test(normalize(clientRequest(instruction)))) return changes;
  const kept = changes.filter(change => path.extname(change.file).toLowerCase() !== ".html" || named.includes(change.file));
  if (changes.length && !kept.length) throw new Error(`La solicitud solo nombra ${named.join(", ")}: edita ahí y no toques otras páginas.`);
  // Lo descartado se avisa: antes se perdía sin que el cliente lo supiera. Lo que propagateShared vuelve a copiar sí cambia: no se avisa.
  const restored = propagateShared(kept, originalFiles, instruction).map(change => change.file);
  for (const { file } of changes.filter(change => !kept.includes(change) && !restored.includes(change.file))) {
    const note = `No se cambió ${file}: la solicitud no nombra esa página.`;
    if (proposal && typeof proposal === "object") {
      proposal.limitations = [...[].concat(proposal.limitations ?? []).filter(text => text !== note), note];
    }
  }
  for (const { file } of kept.filter(change => path.extname(change.file).toLowerCase() === ".css")) {
    const others = pages.filter(page => !named.includes(page) && linkedCss(page, originalFiles[page]).includes(file));
    const note = `El cambio en ${file} también afecta a: ${others.join(", ")}.`;
    if (others.length && proposal && typeof proposal === "object") {
      proposal.limitations = [...[].concat(proposal.limitations ?? []).filter(text => text !== note), note];
    }
  }
  return kept;
}

function validateChanges(plan, originalFiles, instruction = "") {
  if (!plan || !Array.isArray(plan.changes)) {
    throw new Error("El agente devolvió un plan inválido: falta changes.");
  }
  if (plan.changes.length > MAX_CHANGES) {
    throw new Error(`El agente propuso más de ${MAX_CHANGES} archivos.`);
  }

  const allowed = new Set(Object.keys(originalFiles));
  const seen = new Set();
  const normalized = [];
  // edits es el formato normal; content (archivo completo) se sigue aceptando durante la transición.
  // Un edits vacío no descarta en silencio un content que venga al lado.
  const hasEdits = change => Array.isArray(change?.edits) && (change.edits.length || typeof change.content !== "string");
  // gemma edita dos zonas del mismo archivo en dos entradas: se unen sus edits y applyEdits revisa repetidos y solapes.
  // Si alguna trae solo content sigue siendo "archivo duplicado".
  const changes = [];
  const firstOf = new Map();
  for (const change of plan.changes) {
    const file = typeof change?.file === "string" ? change.file.replaceAll("\\", "/") : null;
    const i = firstOf.get(file);
    if (i !== undefined && hasEdits(changes[i]) && hasEdits(change)) changes[i] = { ...changes[i], edits: [...changes[i].edits, ...change.edits] };
    else {
      if (file !== null && i === undefined) firstOf.set(file, changes.length);
      changes.push(change);
    }
  }

  for (const change of changes) {
    const edits = hasEdits(change) ? change.edits : null;
    if (!change || typeof change.file !== "string" || (!edits && typeof change.content !== "string")) {
      throw new Error("Cada cambio debe incluir file y edits (o content).");
    }

    const file = change.file.replaceAll("\\", "/");
    if (
      file.startsWith("/") ||
      file.split("/").includes("..") ||
      !allowed.has(file) ||
      !ALLOWED_EXTENSIONS.has(path.extname(file).toLowerCase())
    ) {
      throw new Error(`Ruta no permitida o inexistente: ${change.file}. Páginas que se pueden editar: ${htmlFiles(originalFiles).join(", ")}`);
    }
    if (seen.has(file)) {
      throw new Error(`El agente devolvió el archivo duplicado: ${file}`);
    }
    // Desde aquí todo (editOnlyIssues, respaldo, integridad, Playwright) recibe el archivo completo.
    const applied = edits && applyEdits(file, originalFiles[file], edits, originalFiles, instruction);
    const content = applied ? applied.content : change.content;
    if (content.length > MAX_FILE_CHARS) {
      throw new Error(`El contenido propuesto para ${file} supera el límite permitido.`);
    }

    seen.add(file);
    if (content !== originalFiles[file]) {
      // Los edits se guardan para mandarle a la reparación la propuesta en el mismo formato.
      normalized.push(applied ? { file, content, edits: applied.edits } : { file, content });
    }
  }

  return normalized;
}

// header/nav/footer de una página, en orden (un <nav> dentro del <header> va con él).
const SHARED_REGION = /<(header|nav|footer)\b[\s\S]*?<\/\1\s*>/gi;
const sharedRegions = html => html.match(SHARED_REGION) || [];
const isFooter = region => /^<footer/i.test(region);

// Fragmento que cambió, ampliado hasta el borde del texto o la etiqueta: "1234" suelto no sirve para encontrar "555-1234" en otra página.
function changedFragment(original, content) {
  let start = 0;
  while (start < original.length && original[start] === content[start]) start++;
  let end = 0;
  while (end < original.length - start && end < content.length - start && original.at(-1 - end) === content.at(-1 - end)) end++;
  start = original.lastIndexOf(">", start - 1) + 1;
  let stop = original.indexOf("<", original.length - end);
  if (stop === -1) stop = original.length;
  return [original.slice(start, stop), content.slice(start, content.length - (original.length - stop))];
}

// Las rutas relativas escritas para la página "from", reescritas para "to" (index.html → blog/post.html: ../):
// href/src, srcset (cada candidato), poster, fondos lazy (data-bg...) y url(...) de un style.
const REBASE_ATTRS = new RegExp(`(\\s(href|src|poster|${[...IMAGE_SET_ATTRS, ...LAZY_BG_ATTRS].join("|")})\\s*=\\s*)(?:"([^"]*)"|'([^']*)')`, "gi");
function rebase(fragment, from, to) {
  const fromDir = path.posix.dirname(from);
  const toDir = path.posix.dirname(to);
  if (fromDir === toDir) return fragment;
  const move = url => {
    const [, file, rest] = /^([^#?]*)(.*)$/s.exec(url);
    if (!file || file.startsWith("/") || file.includes(":")) return url;
    const target = path.posix.relative(toDir, path.posix.join(fromDir, file)) || ".";
    return target + (file.endsWith("/") && !target.endsWith("/") ? "/" : "") + rest;
  };
  return fragment
    .replace(REBASE_ATTRS, (match, prefix, attr, double, single) => {
      const value = double ?? single;
      const quote = double != null ? '"' : "'";
      const moved = /srcset$/i.test(attr) ? value.replace(/(^|,)(\s*)([^\s,]+)/g, (_, comma, space, url) => comma + space + move(url)) : move(value);
      return prefix + quote + moved + quote;
    })
    .replace(CSS_URL, (match, quote, quoted, bare) => {
      const url = quoted ?? bare;
      const at = match.lastIndexOf(url); // la ruta es lo último antes de la comilla y el ")"
      return url ? match.slice(0, at) + move(url) + match.slice(at + url.length) : match;
    });
}

// El modelo edita una página; lo que cambió en su header/nav/footer se copia, solo dentro del header/nav/footer,
// a las demás páginas que tienen el fragmento original: lo del footer al footer y lo del menú al menú ("Contacto" suele estar
// en los dos). Si se pidió en todas las páginas y el cambio está fuera de
// esas zonas, se copia en toda la página. Un pedido sobre una sola página no se copia.
function propagateShared(changes, originalFiles, instruction) {
  const pages = htmlFiles(originalFiles);
  const everywhere = EVERYWHERE.test(clientRequest(instruction));
  if (!everywhere && singlePageRequest(instruction, pages)) {
    // Si el modelo tocó por su cuenta el menú de páginas no pedidas, se completa en todas: en unas sí y en otras no es peor.
    // Con "solo en contacto", o si el pedido nombra las que tocó, no se copia a más.
    const named = namedPages(instruction, pages);
    const touched = changes.map(change => change.file).filter(file => pages.includes(file));
    if (touched.length < 2 || touched.every(file => named.includes(file)) || /\b(?:solo|unicamente) (?:en|para)\b/.test(normalize(clientRequest(instruction)))) return changes;
  }
  const propagated = {};
  const asked = normalize(clientRequest(instruction));
  const zoneAsked = /\bpie\b|\bfooter\b/.test(asked) !== /\bmenu\b|\bnav\b|\bheader\b|\bencabezado\b/.test(asked);

  for (const { file, content } of changes) {
    if (path.extname(file).toLowerCase() !== ".html") continue;
    const original = originalFiles[file];
    const oldRegions = sharedRegions(original);
    const newRegions = sharedRegions(content);
    // Si cambió la cantidad de zonas no se sabe emparejarlas; el chequeo de coherencia lo avisa.
    const pairs = oldRegions.length !== newRegions.length ? [] : oldRegions
      .map((region, i) => [...changedFragment(region, newRegions[i]), region])
      // Si en la propia zona quedó alguna copia sin cambiar, no se sabe cuál cambiar en las demás.
      .filter(([from], i) => oldRegions[i] !== newRegions[i] && from.trim() && !newRegions[i].includes(from));
    if (!pairs.length && everywhere) {
      const [from, to] = changedFragment(original, content);
      if (from.trim() && !content.includes(from)) pairs.push([from, to]);
    }

    for (const other of pages) {
      if (changes.some(change => change.file === other)) continue;
      let current = propagated[other] ?? originalFiles[other];
      for (const [oldFragment, newFragment, source] of pairs) {
        const from = rebase(oldFragment, file, other);
        const to = rebase(newFragment, file, other);
        // Un teléfono o correo puede ir arriba en una página y en el pie de otra; si aquí queda igual en la otra zona o el pedido nombra una, no se cruza.
        // 7 cifras: un año del pie no es el "Desde 2024" del encabezado.
        const anyZone = !zoneAsked && /(?:\d\D{0,2}){7}|@/.test(oldFragment) && !newRegions.some(region => region.includes(oldFragment));
        current = source
          ? current.replace(SHARED_REGION, region => anyZone || isFooter(region) === isFooter(source) ? region.split(from).join(to) : region)
          : current.split(from).join(to);
      }
      if (current !== originalFiles[other]) propagated[other] = current;
    }
  }

  return [...changes, ...Object.entries(propagated).map(([file, content]) => ({ file, content, propagated: true }))];
}


// Solo carpetas automáticas (nombre = fecha ISO); las copias manuales no se tocan.
function pruneBackups() {
  const stamps = fs.readdirSync(BACKUP_DIR)
    .filter(name => /^\d{4}-\d{2}-\d{2}T/.test(name))
    // Los que guardan páginas apartadas no caducan: borrarlos sería perderlas en silencio.
    .filter(name => !fs.existsSync(path.join(BACKUP_DIR, name, ".retirados")))
    .sort();

  for (const name of stamps.slice(0, -MAX_BACKUPS)) {
    fs.rmSync(path.join(BACKUP_DIR, name), { recursive: true, force: true });
  }
}

function createBackup(originalFiles) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(BACKUP_DIR, stamp);

  fs.mkdirSync(backupPath, { recursive: true });

  try {
    // 1. Respaldar todos los archivos originales.
    for (const [file, content] of Object.entries(originalFiles)) {
      const backupFile = path.join(backupPath, file);

      fs.mkdirSync(path.dirname(backupFile), {
        recursive: true
      });

      fs.writeFileSync(backupFile, content, "utf8");
    }

    // 2. Verificar todos los archivos respaldados.
    for (const [file, content] of Object.entries(originalFiles)) {
      const backupFile = path.join(backupPath, file);

      if (!fs.existsSync(backupFile)) {
        throw new Error(
          `No se pudo crear el respaldo de ${file}.`
        );
      }

      const stat = fs.lstatSync(backupFile);

      if (!stat.isFile()) {
        throw new Error(
          `El respaldo de ${file} no es un archivo normal.`
        );
      }

      const backupContent = fs.readFileSync(
        backupFile,
        "utf8"
      );

      if (backupContent !== content) {
        throw new Error(
          `El respaldo de ${file} no coincide con el original.`
        );
      }
    }

    // 3. El respaldo está completo y verificado.
    console.log(
      `Respaldo verificado: ${Object.keys(originalFiles).length} archivos.`
    );

    pruneBackups();
    return backupPath;

  } catch (error) {
    throw new Error(
      `No se pudo verificar el respaldo: ${error.message}. ` +
      `Revisa la carpeta ${backupPath}`
    );
  }
}


function applyChanges(changes, siteDir = SITE_DIR) {
  for (const change of changes) {
    const target = path.join(siteDir, change.file);
    const temp = `${target}.agent-tmp`;

    fs.writeFileSync(temp, change.content, "utf8");
    fs.renameSync(temp, target);
  }
}


function restoreOriginalFiles(backupPath, originalFiles, siteDir = SITE_DIR) {
  const result = restoreFiles({
    backupPath,
    originalFiles,
    siteDir,
    collectSiteFiles,
    // En la vista previa (worktree) nadie edita a mano: lo sobrante es del agente y apartarlo llenaría respaldos que no caducan.
    retire: path.resolve(siteDir) === path.resolve(SITE_DIR)
  });
  // Una página que desaparece del sitio sin aviso se da por perdida: el operador debe saber dónde quedó.
  if (result.retiredFiles.length) {
    result.note = ` No estaban al empezar y se apartaron a ${path.join(path.relative(ROOT_DIR, backupPath), ".retirados")}: ${result.retiredFiles.join(", ")}.`;
    console.warn(result.note.trim());
  }
  return result;
}

async function performChange(instruction, siteDir = SITE_DIR, images = []) {
  const uploadedImages = images.map(image => `assets/uploads/${crypto.randomBytes(8).toString("hex")}.${image.ext}`);
  // B4: el modelo mira las imágenes que su visión decodifica, en el orden de las pistas; las demás solo llevan nombre y ruta.
  const vision = images.filter(image => VISION_TYPES.includes(image.ext)).map(image => image.buffer.toString("base64"));
  let seen = 0;
  if (images.length) fs.mkdirSync(path.join(siteDir, "assets", "uploads"), { recursive: true });
  images.forEach((image, i) => {
    fs.writeFileSync(path.join(siteDir, uploadedImages[i]), image.buffer);
    const size = image.size ? `, mide ${image.size[0]}x${image.size[1]} px` : "";
    const look = VISION_TYPES.includes(image.ext) ? ` (es la imagen adjunta número ${++seen}: mírala para saber qué muestra)` : "";
    instruction += `${IMAGE_HINT}${image.name ? ` ("${image.name}")` : ""}${look}${size}: ${uploadedImages[i]} (ruta desde la raíz del sitio; desde una página en una subcarpeta, como blog/post.html, escribe ../${uploadedImages[i]}). Úsala donde corresponda (src, srcset, <source>, url() de CSS, favicon u og:image) con una ruta relativa (nunca empieces con "/") y, si la etiqueta tiene width/height, ajústalos a su proporción. No agregues etiquetas <meta> ni <link> nuevas.`;
  });

  // Las imágenes subidas solo se conservan si el cambio queda aplicado.
  const removeUploads = (uploads = uploadedImages) => {
    for (const upload of uploads) fs.rmSync(path.join(siteDir, upload), { force: true });
    // Las carpetas solo se borran si quedaron vacías (rmdir falla si no).
    for (const dir of ["assets/uploads", "assets"]) try { fs.rmdirSync(path.join(siteDir, dir)); } catch {}
  };

  // Solo el modo directo toca SITE_DIR (las vistas previas usan un worktree): es lo que una señal debe deshacer.
  const tracked = { siteDir, uploads: uploadedImages, removeUploads };
  if (siteDir === SITE_DIR) activeChange = tracked;

  try {
    const result = await runChange(instruction, siteDir, uploadedImages, vision);
    if (!result.applied) removeUploads();
    else {
      // Una imagen subida que el plan no usó no debe quedar en el sitio (ni en la rama de la vista previa).
      const siteText = collectSiteFiles(siteDir).map(file => fs.readFileSync(path.join(siteDir, file), "latin1")).join("\n");
      const unused = uploadedImages.filter(upload => !siteText.includes(path.posix.basename(upload)));
      if (unused.length) removeUploads(unused);
    }
    return result;
  } catch (error) {
    removeUploads();
    throw error;
  } finally {
    if (activeChange === tracked) activeChange = null;
  }
}

async function runChange(instruction, siteDir, uploadedImages, vision = []) {
  const clientContent = readClientContent();
  const originalFiles = readSite(siteDir);
  const originalHashes = hashSiteFiles(siteDir);
  // El modelo nunca ve los no UTF-8: si el pedido nombra uno, editaría otra página; se corta antes de llamarlo.
  const request = clientRequest(instruction).toLowerCase();
  // La ruta completa con límites: "mi-latin.html", "blog/latin.html" o "latin.html5" no son "latin.html"; «latin.html» o (latin.html) sí.
  // "/latin.html", "./latin.html", "../latin.html", "https://misitio.com/latin.html" y "latin.html." (fin de frase) sí son latin.html.
  // También el host sin esquema ("misitio.com/latin.html", "www.misitio.com/latin.html").
  const requestPaths = request.replace(/https?:\/\/[^/\s]+|(?<![\w./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?=\/)/g, " ");
  const notUtf8Named = [...namedPages(instruction, originalFiles.notUtf8), ...originalFiles.notUtf8
    .filter(file => new RegExp(`(?:^|[^\\w./-])(?:(?:\\.\\.?)?/)?${file.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\.?[\\w-])`).test(requestPaths))][0];
  if (notUtf8Named) {
    return { success: false, applied: false, status: "not_utf8", message: `El archivo ${notUtf8Named} no está en UTF-8; conviértelo antes de pedir cambios en él.`, explanation: "", completedTasks: [], limitations: [] };
  }
  // Antes de inspeccionar: un sitio grande sin página que quepa falla rápido.
  const siteForModel = modelSite(clientRequest(instruction), originalFiles);

  // 1. Inspeccionar el sitio antes de modificarlo: todas las páginas, porque el cambio (o una reparación)
  // puede caer en cualquiera y el header/footer se compara entre ellas. index.html primero.
  // shortcut: con cientos de páginas cada inspección tarda; inspeccionar solo las cambiadas + muestra si molesta.
  const pages = htmlFiles(originalFiles).sort((a, b) => (b === "index.html") - (a === "index.html"));
  const beforeInspection = await inspectSite("before", { siteDir, pages, signal: change.signal });

  if (!beforeInspection?.snapshot) {
    throw new Error("No se pudo inspeccionar el sitio antes del cambio.");
  }
  // Una subpágina que no cargó ANTES haría pasar sus precios y teléfonos de siempre por inventados: se reintenta una vez
  // y, si sigue sin cargar, inventedDataIssues usa el texto de su HTML original.
  const notLoaded = Object.keys(beforeInspection.pages || {}).filter(file => !beforeInspection.pages[file].snapshot);
  if (notLoaded.length) {
    // La primera página va primero porque inspectSite lanza si falla la primera; una que vuelve a fallar queda sin snapshot.
    const retry = await inspectSite("before-retry", { siteDir, pages: [pages[0], ...notLoaded], signal: change.signal }).catch(() => null);
    for (const file of notLoaded) {
      if (!retry?.pages?.[file]?.snapshot) continue;
      beforeInspection.pages[file] = retry.pages[file];
      beforeInspection.failedRequests = [...(beforeInspection.failedRequests || []), ...retry.pages[file].failedRequests.map(request => ({ ...request, page: file }))];
    }
  }
  // Texto que la inspección no da: meta description y og:description (Google y WhatsApp las muestran) y las páginas sin snapshot.
  const descriptions = files => htmlFiles(files).flatMap(file => tagsOf(files[file]).filter(tag => ["description", "og:description"].includes(metaKey(tag)))
    .map(tag => attrOf(tag, "content") || "")).join("\n");
  const extraBefore = [descriptions(originalFiles), ...Object.keys(beforeInspection.pages || {})
    .filter(file => !beforeInspection.pages[file].snapshot && originalFiles[file] != null).map(file => htmlText(originalFiles[file]))].join("\n");

  // 2. Solicitar una propuesta a Ollama. Solo puede devolver archivos que vio (contextFiles);
  // respaldo, integridad y restauración siguen usando originalFiles completo.
  // La pista de imagen subida no es parte del pedido: no debe elegir páginas.
  const { contextFiles, pageIndex } = selectContext(clientRequest(instruction), siteForModel, clientContent.length);
  const prepareChanges = proposal => {
    const notUtf8 = (Array.isArray(proposal?.changes) ? proposal.changes : [])
      .map(change => typeof change?.file === "string" && change.file.replaceAll("\\", "/")).find(file => originalFiles.notUtf8.includes(file));
    if (notUtf8) throw new Error(`El archivo ${notUtf8} no está en UTF-8; conviértelo antes de pedir cambios en él.`);
    const valid = stripUnrequestedTitle(validateChanges(proposal, contextFiles, instruction), originalFiles, instruction, proposal);
    const fixed = completeTruncatedCss(fixUploadPaths(valid, uploadedImages), originalFiles);
    return propagateShared(limitToNamedPages(fixed, originalFiles, instruction, proposal), originalFiles, instruction);
  };
  // Lo propagado se vuelve a copiar después de cada reparación: no hace falta mandárselo al modelo.
  const ownChanges = list => list.filter(change => !change.propagated);
  // Si el plan no pasó prepareChanges, la reparación recibe sus entradas crudas (nunca se aplican) para no perder los edits buenos.
  // Sin los edits cuyo find no apareció: si el modelo los vuelve a ver, los repite en vez de copiar la línea real del error.
  const failedFinds = new Set();
  const rawChanges = proposal => (Array.isArray(proposal?.changes) ? proposal.changes : [])
    .filter(change => change && typeof change === "object" && typeof change.file === "string")
    .map(change => Array.isArray(change.edits) ? { ...change, edits: change.edits.filter(edit => !failedFinds.has(`${change.file.replaceAll("\\", "/")}\0${edit?.find}`)) } : change);

  const modelLoop = Symbol("bucle del modelo");
  let plan = await askOllama(
    buildEditorPrompt(instruction, contextFiles, pageIndex, clientContent), vision
  ).catch(error => {
    // Ningún prompt pide ya el archivo completo, pero si el modelo lo devuelve igual con una página que no cabe
    // en la respuesta (~NUM_PREDICT*3 caracteres) se dice cuál es en vez del genérico "se cortó dos veces".
    const big = Object.keys(contextFiles).filter(file => contextFiles[file].length > NUM_PREDICT * 3);
    if (big.length && /se cortó dos veces/.test(error.message) && !error.repeated) {
      throw new Error(`El modelo se cortó dos veces: ${big.map(file => `${file} (${contextFiles[file].length} caracteres)`).join(", ")} no cabe completo en su respuesta (~${NUM_PREDICT * 3} caracteres). Debe devolver solo edits { find, replace }; prueba de nuevo con una solicitud más concreta.`);
    }
    // gemma entra en bucle justo con lo que la regla de solo editar no permite (secciones nuevas): es un "no se pudo", no un
    // error técnico. Aún no se aplicó nada ni hay respaldo (createBackup va después del plan); las imágenes subidas las
    // borra handleChange porque applied es false. Solo el plan: en revisión, reparación o verificación el bucle sigue
    // como hoy (intento fallido o error que restaura), para no ocultar un fallo a mitad de cambio.
    if (error.code !== "MODEL_LOOP") throw error;
    return modelLoop;
  });
  if (plan === modelLoop) {
    return {
      success: false,
      applied: false,
      status: "model_loop",
      message: "El modelo no logró proponer un cambio para esta solicitud (se repetía sin terminar). No se modificó nada.",
      explanation: "",
      completedTasks: [],
      limitations: ["El agente solo puede editar lo que ya existe (textos, imágenes, enlaces, colores, medidas); agregar secciones o bloques nuevos no se puede. Si era una edición, prueba con una solicitud más corta y concreta."]
    };
  }

  // gemma a veces devuelve un plan con forma rota: se repara como cualquier otro problema, no aborta.
  let changes = [];
  let review = null;
  try {
    changes = prepareChanges(plan);
  } catch (error) {
    error.failedFinds?.forEach(find => failedFinds.add(find));
    review = { approved: false, issues: [error.message], review: "El plan del agente no tiene una forma válida." };
  }

  // Un plan sin cambios (gemma a veces propone find == replace) no está "ya cumplido" si el texto pedido no está en el sitio:
  // el modelo verificador lo daba por bueno. Se repara como cualquier otro problema.
  // shortcut: solo usa el último texto entre comillas ("…", “…” o «…»); un pedido sin comillas sigue dependiendo del modelo.
  if (!review && changes.length === 0) {
    const squash = text => decodeNumeric(text).replace(/&([a-z]+);/gi, (raw, name) => entity(name) ?? raw).replace(/\s+/g, " ").trim();
    // Al quitar o reemplazar ("en lugar de"), el texto entre comillas es el que sale: que no esté no pide repararlo.
    const removing = /\b(quita|quitar|elimina|eliminar|borra|borrar|remueve|saca)\b|\ben (lugar|vez) de\b/i.test(clientRequest(instruction));
    const quoted = !removing && [...clientRequest(instruction).matchAll(/"([^"]+)"|“([^”]+)”|«([^»]+)»/g)].at(-1);
    const wanted = quoted && squash(quoted.slice(1).find(Boolean));
    // En el HTML tal cual (title, alt) o sin etiquetas: "Hola <strong>mundo</strong>" ya dice "Hola mundo".
    if (wanted && !Object.values(originalFiles).some(content => [content, htmlText(content)].some(text => squash(text).includes(wanted)))) {
      review = { approved: false, issues: [`El plan no cambia nada y el texto pedido "${wanted}" no está en el sitio: haz el cambio para que aparezca exactamente.`], review: "Plan sin cambios." };
    }
  }

if (!review && changes.length === 0) {
  // Comprobar si el sitio ya cumple la solicitud.
  const currentVerification = await verifyCurrentState(
    instruction,
    beforeInspection,
    clientContent
  );

  if (currentVerification.approved === true) {
    return {
      success: true,
      applied: false,
      status: "already_satisfied",
      message: "La solicitud ya está cumplida. No se necesitan modificaciones.",
      explanation: plan.explanation || "",
      completedTasks: currentVerification.verifiedTasks || [],
      limitations: [],
      modifiedFiles: [],
      verification: currentVerification
    };
  }

  return {
    success: false,
    applied: false,
    status: "not_satisfied",
    message: "El agente no propuso cambios y el sitio todavía no cumple la solicitud.",
    explanation: plan.explanation || "",
    verification: currentVerification,
    completedTasks: plan.completedTasks || [],
    limitations: plan.limitations || []
  };
}


  // 3. Primera revisión del código propuesto.
  review ??= await reviewChanges(instruction, originalFiles, changes, uploadedImages, clientContent);

  if (review.approved !== true) {
    // Un find mal copiado es el fallo típico de buscar/reemplazar: se reintenta una vez con el error, como en el bucle de abajo.
    let issues = review.issues || [];
    for (let tries = 0; ; tries++) {
      try {
        plan = await repairChanges(
          instruction,
          contextFiles,
          ownChanges(changes).length ? ownChanges(changes) : rawChanges(plan),
          issues,
          clientContent,
          vision
        );
        changes = prepareChanges(plan);
        break;
      } catch (error) {
        if (error.code === "CHANGE_TIMEOUT") throw error;
        if (tries) {
          return {
            success: false,
            applied: false,
            message: `La primera corrección devolvió un plan inválido: ${error.message}`,
            review
          };
        }
        error.failedFinds?.forEach(find => failedFinds.add(find));
        issues = [...issues, error.message];
      }
    }

    if (changes.length === 0) {
      return {
        success: false,
        applied: false,
        message: "La primera corrección no produjo cambios.",
        explanation: plan.explanation || "",
        review
      };
    }

    review = await reviewChanges(instruction, originalFiles, changes, uploadedImages, clientContent);

    // Si solo falla la regla de editar con problemas nuevos (el find ya calzó, ahora falta una etiqueta), una reparación más;
    // si son los mismos, otra llamada repetiría el error.
    if (review.approved !== true && review.editOnly && review.issues.some(issue => !issues.includes(issue))) {
      try {
        plan = await repairChanges(instruction, contextFiles, ownChanges(changes), review.issues, clientContent, vision);
        const again = prepareChanges(plan);
        if (again.length) {
          changes = again;
          review = await reviewChanges(instruction, originalFiles, changes, uploadedImages, clientContent);
        }
      } catch (error) {
        if (error.code === "CHANGE_TIMEOUT") throw error;
        review = { ...review, issues: [...review.issues, error.message] };
      }
    }

    if (review.approved !== true) {
      return {
        success: false,
        applied: false,
        message: "La revisión del código rechazó la propuesta. No se modificaron los archivos.",
        explanation: plan.explanation || "",
        review,
        limitations: plan.limitations || []
      };
    }
  }

  // 4. Respaldar el estado original completo.
  const backupPath = createBackup(originalFiles);
  if (activeChange?.siteDir === siteDir) Object.assign(activeChange, { backupPath, originalFiles });

  let currentChanges = changes;
  let previousChanges = [];
  let currentPlan = plan;
  let lastVerification = null;
  let lastReview = review;

  let restorationAttempted = false;

  try {
    // Tres aplicaciones como máximo:
    // una inicial y dos intentos de reparación.
let repairAttempts = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {

      // Aplicar la propuesta actual y revertir a su versión original
      // los archivos del intento anterior que esta propuesta ya no toca.
      const reverts = previousChanges
        .filter(prev => !currentChanges.some(change => change.file === prev.file))
        .map(prev => ({ file: prev.file, content: originalFiles[prev.file] }));

      applyChanges([...reverts, ...currentChanges], siteDir);
      previousChanges = currentChanges;

      // Comprobar la integridad real de todos los archivos.
      const actualFiles = readSite(siteDir);

      const integrity = verifyFileIntegrity(
        originalFiles,
        currentChanges,
        actualFiles
      );

      integrity.issues.push(...verifyOtherFiles(originalHashes, hashSiteFiles(siteDir), originalFiles));
      integrity.approved = integrity.issues.length === 0;

      console.log(`Integridad ${attempt}:`, integrity);

      if (!integrity.approved) {
        throw new Error(
          "La barrera de integridad rechazó los cambios: " +
          integrity.issues.join("; ")
        );
      }

      // Inspeccionar el sitio después de modificarlo.
      const afterInspection = await inspectSite(
        `attempt-${attempt}`,
        { siteDir, pages, signal: change.signal }
      );

      // Comparar el resultado con la solicitud original.
      const verification = await verifyChange(
        instruction,
        beforeInspection,
        afterInspection,
        clientContent,
        { before: extraBefore, after: descriptions(actualFiles) },
        ownChanges(currentChanges).map(({ file, content, edits }) => {
          // Sin edits, las líneas que ya no están y las nuevas.
          const [was, now] = [originalFiles[file], content].map(text => text.split("\n"));
          return { file, antes: edits ? edits.map(edit => edit.find) : was.filter(line => !now.includes(line)),
            despues: edits ? edits.map(edit => edit.replace) : now.filter(line => !was.includes(line)) };
        })
      );

      lastVerification = verification;

      console.log(`Verificación ${attempt}:`, verification);

      // 5. Si la verificación aprueba, conservar los cambios.
      if (verification.approved === true) {
        const changedPages = currentChanges.map(change => change.file).filter(file => /\.html$/i.test(file));
        const named = namedPages(instruction, htmlFiles(originalFiles));
        return {
          success: true,
          applied: true,
          // Quien pidió "en la portada…" debe saber que el menú o el pie cambió en más páginas.
          explanation: (currentPlan.explanation || "Cambios aplicados y verificados.") +
            (changedPages.length > 1 && named.length && changedPages.some(file => !named.includes(file))
              ? " Esa parte se repite en todo el sitio, así que el cambio también se ve en otras páginas." : ""),
          completedTasks: currentPlan.completedTasks || [],
          // Lo que se copia a todas las páginas (o el header/footer) no llega a las no UTF-8: el cliente debe saberlo.
          // Solo páginas: un .css o .js no UTF-8 no es "una página que no se cambió".
          limitations: [...[].concat(currentPlan.limitations ?? []), ...(originalFiles.notUtf8.some(file => /\.html?$/i.test(file)) && (EVERYWHERE.test(clientRequest(instruction))
            || (!singlePageRequest(instruction, htmlFiles(originalFiles)) && currentChanges.some(change => Object.hasOwn(originalFiles, change.file)
              && sharedRegions(originalFiles[change.file]).join("\0") !== sharedRegions(change.content).join("\0"))))
            ? [`No se cambiaron estas páginas porque no están en UTF-8: ${originalFiles.notUtf8.filter(file => /\.html?$/i.test(file)).join(", ")}`] : [])],
          modifiedFiles: currentChanges.map(change => change.file),
          backup: path.relative(ROOT_DIR, backupPath),
          review: lastReview.review || "",
          verification,
          attempts: attempt
        };
      }

      // 6. Si falla el tercer intento, salir para restaurar.
      if (attempt === 3) {
        break;
      }

      // 7. Preparar una reparación.
      let repaired = false;
      let repairIssues = verification.issues || [];
      let repeated = 0;

      while (repairAttempts < 2) {
  repairAttempts++;
        let repairedPlan;
        let repairedChanges;
        try {
          repairedPlan = await repairChanges(
            instruction,
            contextFiles,
            ownChanges(currentChanges),
            repairIssues,
            clientContent,
            vision
          );
          repairedChanges = prepareChanges(repairedPlan);
        } catch (error) {
          if (error.code === "CHANGE_TIMEOUT") throw error;
          // Un plan roto o que pide un archivo que el modelo no vio es un intento fallido, no un error del proceso.
          repairIssues = [...repairIssues, error.message];
          continue;
        }

        if (repairedChanges.length === 0) {
          repairIssues = [
            ...repairIssues,
            "La reparación no produjo cambios nuevos."
          ];
          break;
        }

        // Los mismos archivos con el mismo contenido ya se aplicaron y verificaron: no se repite la revisión ni Playwright.
        const sameAs = list => JSON.stringify(list.map(change => [change.file, change.content]).sort());
        if (sameAs(repairedChanges) === sameAs(currentChanges)) {
          repairIssues = [...repairIssues, "La corrección anterior repitió exactamente los mismos cambios; cambia el fragmento indicado."];
          if (repeated++) break;
          continue;
        }

        // La propuesta reparada también debe pasar
        // la revisión del código antes de aplicarse.
        const repairedReview = await reviewChanges(instruction, originalFiles, repairedChanges, uploadedImages, clientContent);

        if (repairedReview.approved === true) {
          currentChanges = repairedChanges;
          currentPlan = repairedPlan;
          lastReview = repairedReview;
          repaired = true;
          break;
        }

        repairIssues = [
          ...repairIssues,
          ...(repairedReview.issues || []),
          repairedReview.review || "La revisión rechazó la reparación."
        ];
      }

      if (!repaired) {
        break;
      }
    }

    // 8. Si no se aprobó ningún intento, restaurar originales.
    restorationAttempted = true;
    const { note = "" } = restoreOriginalFiles(backupPath, originalFiles, siteDir);

    return {
      success: false,
      applied: false,
      message: `El agente no logró verificar el cambio. Se restauraron los archivos originales.${note}`,
      explanation: currentPlan.explanation || "",
      backup: path.relative(ROOT_DIR, backupPath),
      verification: lastVerification,
      review: lastReview.review || "",
      modifiedFiles: currentChanges.map(change => change.file)
    };

  } catch (error) {

    // No repetir una restauración que ya se intentó.
    if (restorationAttempted) {
      // El code (OLLAMA_DOWN, ENOSPC) sobrevive al envoltorio para que change.failed lo lleve.
      throw Object.assign(new Error(
        `El proceso falló y la restauración no pudo completarse: ${error.message}. ` +
        `Revisa el respaldo en ${backupPath}`
      ), { code: error.code });
    }

    // Intentar recuperar el sitio si todavía no se había intentado.
    restorationAttempted = true;

    let note = "";
    try {
      ({ note = "" } = restoreOriginalFiles(backupPath, originalFiles, siteDir));
    } catch (restoreError) {
      throw Object.assign(new Error(
        `Error durante el proceso: ${error.message}. ` +
        `También falló la restauración: ${restoreError.message}. ` +
        `Revisa el respaldo en ${backupPath}`
      ), { code: error.code });
    }

    throw Object.assign(new Error(
      `${error.message}. Se restauraron los archivos originales.${note}`
    ), { code: error.code });
  }
}



// ---------- Ramas, vista previa y aprobación ----------

const STATE_FILE = path.join(PREVIEW_DIR, "estado.json");
// Registro permanente para administradores (estado.json se recorta a los 30 días): qué se pidió, qué hizo el
// agente y el commit; "git show <commit>" en el repo del sitio da el código exacto.
const HISTORY_FILE = path.join(PREVIEW_DIR, "historial.jsonl");

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // El diff de un cambio puede pasar del 1 MB por defecto.
    maxBuffer: 20 * 1024 * 1024
  }).trim();
}

// Solo se trabaja con ramas si el sitio es la raíz de su propio repo git.
function isGitRoot(dir) {
  try {
    return fs.realpathSync(git(dir, "rev-parse", "--show-toplevel")) === fs.realpathSync(dir);
  } catch {
    return false;
  }
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (error) {
    // No se trata como vacío: eso haría que los cambios pendientes parecieran huérfanos y se borraran.
    throw new Error(`${STATE_FILE} está dañado (${error.message}). Corrígelo a mano o renómbralo.`);
  }
}

function writeState(state) {
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  // Temporal + rename: si el proceso muere a mitad, estado.json queda entero.
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

function saveState(id, data) {
  const state = loadState();
  state[id] = { ...state[id], ...data, updatedAt: new Date().toISOString() };
  writeState(state);
}

function ageMs(entry) {
  return Date.now() - Date.parse(entry.updatedAt);
}

// Un pendiente vencido ya no se ve ni se decide, aunque la limpieza todavía no lo haya marcado.
function isExpired(entry) {
  return entry.status === "expired" || (entry.status === "pending" && ageMs(entry) > PENDING_TTL_MS);
}

function removePreview(id) {
  // Cada paso por separado: si uno falla, los demás igual limpian; una carpeta que no se deja borrar se reintenta en la próxima limpieza.
  try { fs.rmSync(path.join(PREVIEW_DIR, id), { recursive: true, force: true }); } catch (error) { console.error(`No se pudo borrar la vista previa ${id}: ${error.message}`); }
  try { git(SITE_DIR, "worktree", "prune"); } catch {}
  try { git(SITE_DIR, "branch", "-D", `cambio/${id}`); } catch {}
}

// Ramas y carpetas que quedaron de un cambio interrumpido (p. ej. el servidor se reinició).
function cleanOrphanPreviews() {
  if (!isGitRoot(SITE_DIR)) return [];

  const state = loadState();
  const folders = fs.existsSync(PREVIEW_DIR)
    ? fs.readdirSync(PREVIEW_DIR, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name)
    : [];
  const branchIds = git(SITE_DIR, "branch", "--list", "--format=%(refname:short)", "cambio/*")
    .split("\n").filter(Boolean).map(branch => branch.slice("cambio/".length));

  // Huérfanos: sin estado pendiente, o pendientes que nadie decidió en PENDING_TTL_MS.
  const orphans = [...new Set([...folders, ...branchIds])]
    .filter(id => state[id]?.status !== "pending" || ageMs(state[id]) > PENDING_TTL_MS);
  orphans.forEach(removePreview);

  const now = new Date().toISOString();
  const expired = [];
  for (const [id, entry] of Object.entries(state)) {
    if (entry.status === "pending" && orphans.includes(id)) {
      state[id] = { ...entry, status: "expired", updatedAt: now };
      expired.push(id);
    } else if (entry.status !== "pending" && ageMs(entry) > STATE_TTL_MS) {
      delete state[id];
    }
  }
  if (fs.existsSync(STATE_FILE)) writeState(state);
  // Solo tras guardar y solo los que pasaron de pending a expired en esta pasada: así no se avisa dos veces.
  for (const id of expired) notify("change.expired", { id, ref: state[id].ref ?? null, instruction: state[id].instruction });

  // Las imágenes de cambios rechazados se quedan como objetos sueltos en sitio/.git.
  if (orphans.length) try { git(SITE_DIR, "prune", "--expire=2.days.ago"); } catch {}

  return orphans;
}

function assertSiteCommitted() {
  if (git(SITE_DIR, "status", "--porcelain")) {
    // code: el aviso change.approve_failed dice al integrador qué arreglar sin parsear el texto.
    throw Object.assign(httpError(409, "El sitio tiene cambios sin commit. Haz commit en el repo del sitio antes de continuar."), { code: "site_uncommitted" });
  }
  // Con HEAD separado, aprobar o publicar moverían un commit suelto, no main.
  try { git(SITE_DIR, "symbolic-ref", "-q", "HEAD"); } catch {
    throw Object.assign(httpError(409, "El sitio no está en una rama (HEAD separado). Vuelve a main antes de continuar."), { code: "detached_head" });
  }
}

// Un merge cortado a la mitad deja archivos a medio escribir y el agente rechazaría todo pedido por "cambios sin commit".
// El sitio (limpio antes del merge) vuelve a before y solo se borra lo que target agrega: lo demás no es del agente.
// También puede fallar (index.lock, disco lleno): no lanza, para no tapar el error original.
function undoMerge(before, target) {
  try {
    const added = git(SITE_DIR, "diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", before, target).split("\0").filter(Boolean);
    git(SITE_DIR, "reset", "-q", "--hard", before);
    if (added.length) git(SITE_DIR, "--literal-pathspecs", "clean", "-fq", "--", ...added);
  } catch (error) {
    console.error(`No se pudo devolver el sitio a ${before}:`, error.stderr?.toString().trim() || error.message);
  }
}

// Resultado del último syncSite. Solo lo ve el operador (/api/health e historial), nunca el cliente.
let siteConflict = false;
const SITE_CONFLICT = "El sitio del agente y el repo del cliente (origin/main) divergieron. Una persona tiene que unirlos antes de pedir más cambios.";
const SYNC_TIMEOUT_MS = 5000;

// Con remote "origin" (el repo del cliente, donde suben los devs) baja origin/main antes de cada cambio, solo por
// fast-forward. Nunca rebasa ni sube: reescribir commits del agente rompería los "git show <commit>" del historial, y
// subir es cosa de AGENT_PUBLISH_CMD. Sin origin no hace nada. Nunca lanza: un fallo deja trabajar con el sitio local.
async function syncSite() {
  // Sin repo u origin no hay con qué divergir: se limpia un conflicto anterior (p. ej. el operador quitó el remote).
  if (!isGitRoot(SITE_DIR)) { siteConflict = false; return; }
  try { git(SITE_DIR, "remote", "get-url", "origin"); } catch { siteConflict = false; return; }
  try {
    // Asíncrono, con tope y sin pedir contraseña: sin red no congela el servidor ni las aprobaciones por link.
    await promisify(execFile)("git", ["-C", SITE_DIR, "fetch", "--quiet", "origin", "main"], { timeout: SYNC_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  } catch (error) {
    console.error(`No se pudo bajar origin/main; se sigue con el sitio local: ${error.killed ? `sin respuesta en ${SYNC_TIMEOUT_MS / 1000} s` : String(error.stderr || error.message).trim()}`);
  }
  try {
    // Sin fetch exitoso se compara con el último origin/main bajado; si nunca se bajó, no hay con qué comparar.
    let remote;
    try { remote = git(SITE_DIR, "rev-parse", "--verify", "-q", "refs/remotes/origin/main"); } catch { return; }
    const head = git(SITE_DIR, "rev-parse", "HEAD");
    // Al día o adelante (cambios del agente aún sin subir): nada que bajar.
    if (isAncestor(remote, head)) { siteConflict = false; return; }
    if (!isAncestor(head, remote)) {
      // Una línea por conflicto nuevo, no por cada pedido rechazado mientras dura; el 409 no depende de que se anote.
      const fresh = !siteConflict;
      siteConflict = true;
      if (fresh) fs.appendFileSync(HISTORY_FILE, JSON.stringify({ date: new Date().toISOString(), status: "site_conflict", head, origin: remote }) + "\n", { mode: 0o600 });
      return;
    }
    siteConflict = false;
    // Con un cambio en curso, edición sin commit o HEAD separado no se mueve main: startChange da el 409 de siempre.
    if (changeInProgress) return;
    try { assertSiteCommitted(); } catch { return; }
    try { git(SITE_DIR, "merge", "--ff-only", "--quiet", remote); } catch (error) { undoMerge(head, remote); throw error; }
  } catch (error) {
    console.error(`No se pudo sincronizar con origin/main: ${error.message}`);
  }
}

async function changeInBranch(instruction, images, id = newChangeId()) {
  // Las ramas salen del último commit: una edición sin commit no se vería en el cambio.
  assertSiteCommitted();
  cleanOrphanPreviews();
  const branch = `cambio/${id}`;
  const worktree = path.join(PREVIEW_DIR, id);

  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  git(SITE_DIR, "worktree", "add", "-b", branch, worktree, "HEAD");

  try {
    const result = await performChange(instruction, worktree, images);

    if (!result.applied) {
      removePreview(id);
      return result;
    }

    git(worktree, "add", "-A");
    // Un .gitignore del sitio que ignore uploads/ o *.png dejaría fuera la imagen nueva: la vista previa se vería bien y el sitio publicado, roto.
    // El worktree es nuevo: lo ignorado en assets/uploads es solo lo que subió este cambio.
    const ignoredUploads = git(worktree, "ls-files", "--others", "--ignored", "--exclude-standard", "--", "assets/uploads").split("\n").filter(Boolean);
    if (ignoredUploads.length) git(worktree, "add", "-f", "--", ...ignoredUploads);
    git(
      worktree,
      "-c", "user.name=Agente",
      "-c", "user.email=agente@localhost",
      "commit", "-m", `Cambio ${id}: ${instruction.slice(0, 72)}`
    );

    // Pedido mixto: startChange ya guardó el pedido completo; el modelo recibió solo la parte posible.
    saveState(id, { status: "pending", branch, instruction: loadState()[id]?.instruction ?? instruction, explanation: result.explanation || "", modifiedFiles: result.modifiedFiles });

    return {
      ...result,
      status: "pending_approval",
      id,
      branch,
      previewPath: `/preview/${previewIdOf(id)}/`,
      reviewPath: `/review/${id}`,
      expiresAt: new Date(Date.now() + PENDING_TTL_MS).toISOString()
    };
  } catch (error) {
    removePreview(id);
    throw error;
  }
}

// El id va en la URL que se comparte con el cliente: debe ser difícil de adivinar.
function newChangeId() {
  return `${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}`;
}

// S3: los scripts del sitio leen su propia URL en la vista previa: va un id derivado que solo sirve para ver, no para aprobar.
function previewIdOf(id) {
  return crypto.createHash("sha256").update(id).digest("hex").slice(0, 32);
}

// Los pendientes de antes de S3 guardaron el enlace con el id real, que ya da 404 (redirigirlo seguiría aceptando ese id en la URL).
function updatePreviewLinks() {
  const state = loadState();
  const old = Object.keys(state).filter(id => state[id].status === "pending" && state[id].result?.previewPath === `/preview/${id}/`);
  for (const id of old) {
    const { result } = state[id];
    const previewPath = `/preview/${previewIdOf(id)}/`;
    state[id] = { ...state[id], result: { ...result, previewPath, ...(result.previewUrl && { previewUrl: result.previewUrl.replace(result.previewPath, previewPath) }) } };
  }
  // Sin saveState: renovaría updatedAt y alargaría el plazo para aprobar.
  if (old.length) writeState(state);
}

// Un cambio que seguía "running" al arrancar se cortó (el proceso murió): fallido, para que el chat no espere siempre.
function failInterruptedChanges() {
  const state = loadState();
  const running = Object.keys(state).filter(id => state[id].status === "running");
  // Sin git el modo directo escribe sobre el sitio real: si el proceso murió sin restaurar, queda el respaldo.
  const error = running.length && !isGitRoot(SITE_DIR)
    ? `El agente se reinició a mitad del cambio y el sitio pudo quedar a medio cambiar. Revisa el respaldo más reciente en ${BACKUP_DIR} antes de pedirlo de nuevo.`
    : "El agente se reinició a mitad del cambio. Pídelo de nuevo.";
  for (const id of running) {
    state[id] = {
      ...state[id],
      status: "failed",
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      result: { success: false, applied: false, error, limitations: state[id].limitations || [], httpStatus: 500 }
    };
  }
  if (running.length) writeState(state);
  // Sin seconds: contaría el tiempo que el proceso estuvo caído.
  for (const id of running) {
    logFailure(id, state[id].instruction, state[id].result.error, null);
    // code "interrupted": el integrador distingue un reinicio del agente de un fallo del propio cambio.
    notify("change.failed", { id, ref: state[id].ref ?? null, instruction: state[id].instruction, error: brief(state[id].result.error), code: "interrupted", limitations: state[id].result.limitations });
  }
  return running;
}

const SITE_CHANGED = "El sitio cambió desde que se creó esta rama. Recházala y vuelve a pedir el cambio.";
const SITE_REBASED = "Tu sitio cambió mientras revisabas. Actualizamos la vista previa con la versión actual: revísala y vuelve a aceptar.";

// merge-base --is-ancestor: 0 sí, 1 no; otro código es un error real de git.
function isAncestor(older, newer) {
  try {
    git(SITE_DIR, "merge-base", "--is-ancestor", older, newer);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

// ff-only; si main avanzó (otro cambio aprobado), la rama se rebasa sobre main en su worktree y NO se publica:
// 409 para que el cliente revise la vista previa rebasada (main + cambio) y la próxima aprobación entre por ff-only.
// Si main tocó un archivo que el cambio también toca, no se rebasa: hay que pedir el cambio de nuevo.
function publishBranch(id, branch) {
  try {
    git(SITE_DIR, "merge", "--ff-only", branch);
    return;
  } catch (error) {
    if (isAncestor("HEAD", branch)) throw error;
  }
  const head = git(SITE_DIR, "rev-parse", "HEAD");
  const base = git(SITE_DIR, "merge-base", head, branch);
  const touched = range => git(SITE_DIR, "diff", "--name-only", "--no-renames", range).split("\n").filter(Boolean);
  const ours = new Set(touched(`${base}..${branch}`));
  if (touched(`${base}..${head}`).some(file => ours.has(file))) throw Object.assign(httpError(409, SITE_CHANGED), { code: "site_changed" });

  const worktree = path.join(PREVIEW_DIR, id);
  try {
    git(worktree, "-c", "user.name=Agente", "-c", "user.email=agente@localhost", "rebase", head);
  } catch (error) {
    // Solo un conflicto es "el sitio cambió"; un hook, un lock o el worktree borrado son errores reales (500 en decideChange).
    let conflict = false;
    try { conflict = git(worktree, "diff", "--name-only", "--diff-filter=U") !== ""; } catch {}
    try { git(worktree, "rebase", "--abort"); } catch {}
    if (conflict) throw Object.assign(httpError(409, SITE_CHANGED), { code: "site_changed" });
    throw error;
  }
  throw httpError(409, SITE_REBASED);
}

// Con comando de publicación se guarda ya como interrumpida: si el proceso muere antes de subirla, notifyInterruptedPublishes avisa al arrancar.
function approvedState(commit) {
  return { status: "approved", ...(process.env.AGENT_PUBLISH_CMD && { publish: { ok: false, error: "Publicación interrumpida", at: new Date().toISOString(), commit } }) };
}

// La decisión ya está guardada: sin historial igual se limpia, se publica y se avisa.
function logDecision(id, entry, status, commit, reason = "") {
  try {
    fs.appendFileSync(HISTORY_FILE, JSON.stringify({
      date: new Date().toISOString(), id, status, instruction: entry.instruction, explanation: entry.explanation || "",
      modifiedFiles: entry.modifiedFiles || [], reason: reason || null, commit
    }) + "\n", { mode: 0o600 });
  } catch (error) {
    console.error(`No se pudo anotar ${id} (${status}${commit ? `, commit ${commit}` : ""}) en el historial: ${error.message}`);
  }
}

// El proceso murió entre el merge y el guardado: el cambio ya está en main, y dejarlo pendiente haría mentir a "rechazado" o "caducado".
// La rama siempre lleva un commit propio, así que solo es ancestro de main si se unió. Va antes de cleanOrphanPreviews, que borra la rama.
function recoverMergedApprovals() {
  if (!isGitRoot(SITE_DIR)) return [];
  const merged = [];
  for (const [id, entry] of Object.entries(loadState())) {
    if (entry.status !== "pending") continue;
    try {
      const commit = git(SITE_DIR, "rev-parse", "--verify", "-q", `refs/heads/cambio/${id}`);
      if (!isAncestor(commit, "HEAD")) continue;
      saveState(id, approvedState(commit));
      logDecision(id, entry, "approved", commit);
      // Con comando de publicación avisa notifyInterruptedPublishes, con published: false.
      if (!process.env.AGENT_PUBLISH_CMD) notify("change.approved", { id, ref: entry.ref ?? null, published: null });
      merged.push(id);
    } catch (error) {
      // Un pendiente sin rama (o con git roto) no impide revisar los demás.
      console.error(`No se pudo comprobar si ${id} ya estaba en main: ${error.message}`);
    }
  }
  return merged;
}

async function decideChange(id, action, reason = "") {
  const entry = loadState()[id];

  if (!entry) throw httpError(404, "Cambio no encontrado.");
  // Vencido pero aún sin marcar por la limpieza; el ya marcado cae abajo como "descartado por caducar".
  if (entry.status === "pending" && isExpired(entry)) throw httpError(409, "El cambio caducó; pídelo de nuevo");
  if (entry.status !== "pending") {
    const done = { approved: "aprobado", rejected: "rechazado", expired: "descartado por caducar" };
    throw httpError(409, `El cambio ya fue ${done[entry.status] || entry.status}.`);
  }

  let undo;
  if (action === "approve") {
    assertSiteCommitted();
    const before = git(SITE_DIR, "rev-parse", "HEAD");
    undo = () => undoMerge(before, entry.branch);
    try {
      publishBranch(id, entry.branch);
    } catch (error) {
      // Un 409 no movió main ni tocó el sitio: no hay nada que deshacer.
      if (error.status !== 409) undo();
      console.error(`No se pudo aprobar ${id}:`, error.stderr?.toString().trim() || error.message);
      if (error.message === SITE_REBASED) {
        // La vista previa cambió: se renueva el plazo y se reenvía el enlace para que el cliente vuelva a revisarla.
        // Sin estado.json escribible el 409 "revísala" sigue saliendo igual; solo no se renueva el plazo.
        // Si no se pudo guardar, el aviso lleva el plazo que de verdad sigue vigente (el de antes).
        let expiresAt = new Date(Date.parse(entry.updatedAt) + PENDING_TTL_MS).toISOString();
        try {
          saveState(id, {});
          expiresAt = new Date(Date.now() + PENDING_TTL_MS).toISOString();
        } catch (stateError) { console.error(`No se pudo renovar el plazo de ${id}: ${stateError.message}`); }
        notify("change.pending", { id, ref: entry.ref ?? null, instruction: entry.instruction, explanation: entry.explanation || "", reviewUrl: entry.result?.reviewUrl, previewUrl: entry.result?.previewUrl, expiresAt, rebased: true });
      }
      if (error.status === 409) throw error;
      throw Object.assign(httpError(500, `No se pudo publicar el cambio: ${error.stderr?.toString().trim() || error.message}`), { code: "git_error" });
    }
  }

  const status = action === "approve" ? "approved" : "rejected";
  let commit = null;
  try {
    if (action === "approve") commit = git(SITE_DIR, "rev-parse", "HEAD");
    saveState(id, status === "rejected" ? { status, reason } : approvedState(commit));
  } catch (error) {
    // Sigue "pending": main vuelve atrás para que rechazar o caducar no deje el cambio publicado.
    // Un SIGKILL entre el merge y el guardado no pasa por aquí: lo resuelve recoverMergedApprovals al arrancar.
    undo?.();
    throw error;
  }
  logDecision(id, entry, status, commit, reason);
  // Después de guardar: si saveState falla, la rama sigue y se puede reaprobar.
  removePreview(id);
  // main ya avanzó: si subir al hosting falla no se revierte (sería destructivo) ni se vuelve error HTTP; se reintenta con POST /api/publish.
  const publish = status === "approved" ? await publishSite(id) : null;
  if (status === "approved") notify("change.approved", { id, ref: entry.ref ?? null, published: publish ? publish.ok : null });
  else notify("change.rejected", { id, ref: entry.ref ?? null, reason });

  return { success: true, id, status, reason: status === "rejected" ? reason : undefined, published: publish ? publish.ok : null };
}

// Un rsync o FTP de un sitio grande tarda minutos; a los 10 se da por colgado. Las pruebas lo bajan con AGENT_PUBLISH_TIMEOUT_MS.
const PUBLISH_TIMEOUT_MS = Number(process.env.AGENT_PUBLISH_TIMEOUT_MS) || 10 * 60 * 1000;
const PUBLISH_OUTPUT_CHARS = 2000;

// Sube main al hosting con AGENT_PUBLISH_CMD (lo pone el operador). El id y el commit van solo por entorno, nunca dentro
// del comando. Asíncrono: un rsync largo no congela el servidor. null sin comando; si no, { ok, at, commit, error?, output? }.
function runPublish(id) {
  const cmd = process.env.AGENT_PUBLISH_CMD;
  if (!cmd) return Promise.resolve(null);
  let commit = "";
  try { commit = git(SITE_DIR, "rev-parse", "HEAD"); } catch {}
  return new Promise(resolve => {
    let output = "";
    let done = false;
    const keep = chunk => { output = (output + chunk).slice(-PUBLISH_OUTPUT_CHARS); };
    const finish = error => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Un hijo en segundo plano (ssh ControlPersist, "cmd &") hereda las tuberías: no se espera a que las cierre.
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ok: !error, at: new Date().toISOString(), commit, ...(error && { error }), ...(output.trim() && { output: output.trim() }) });
    };
    // detached: el timeout mata al grupo entero (sh y el rsync que lanzó), no solo a sh.
    const child = spawn("sh", ["-c", cmd], {
      cwd: SITE_DIR, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, AGENT_TOKEN: undefined, AGENT_NOTIFY_SECRET: undefined, AGENT_CHANGE_ID: id || "", AGENT_COMMIT: commit }
    });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
      finish(`El comando de publicación tardó más de ${Math.round(PUBLISH_TIMEOUT_MS / 1000)} s y se cortó.`);
    }, PUBLISH_TIMEOUT_MS);
    for (const stream of [child.stdout, child.stderr]) { stream.setEncoding("utf8"); stream.on("data", keep); }
    child.on("error", error => finish(`No se pudo ejecutar el comando de publicación: ${error.message}`));
    child.on("exit", (code, signal) => finish(code === 0 ? null : `El comando de publicación terminó con ${signal ? `la señal ${signal}` : `código ${code}`}.`));
  });
}

// Corre la publicación y la anota (estado.json del cambio e historial si falla). Nunca lanza: el cambio ya está aprobado.
// Publicación en curso ({ id, at }): shutdown la anota como interrumpida.
let publishing = null;

async function publishSite(id, retry = false) {
  if (!process.env.AGENT_PUBLISH_CMD) return null;
  publishing = { id, at: new Date().toISOString() };
  try {
    // Sin saveState (ver abajo). Si el proceso muere a mitad, queda esto y no el resultado anterior.
    const state = loadState();
    // commit: el aviso de arranque dice qué versión quedó sin subir.
    let commit = "";
    try { commit = git(SITE_DIR, "rev-parse", "HEAD"); } catch {}
    if (id && state[id]) writeState({ ...state, [id]: { ...state[id], publish: { ok: false, error: "Publicación interrumpida", at: publishing.at, commit, ...(retry && { retry: true }) } } });
  } catch (error) {
    console.error(`No se pudo anotar el inicio de la publicación de ${id || "main"}: ${error.message}`);
  }
  const publish = await runPublish(id);
  publishing = null;
  let ref = null;
  // ref solo enriquece el aviso: un estado.json ilegible no debe impedir avisar.
  try { ref = loadState()[id]?.ref ?? null; } catch {}
  if (publish.ok) notify("publish.ok", { id, ref, commit: publish.commit });
  else {
    console.error(`No se pudo publicar ${id || "main"} en el hosting: ${publish.error}`);
    notify("publish.failed", { id, ref, commit: publish.commit, error: brief(publish.error) });
  }
  try {
    // Sin saveState: renovaría updatedAt y un reintento sobre un aprobado viejo lo metería en last24h y atrasaría su limpieza.
    const state = loadState();
    if (id && state[id]) writeState({ ...state, [id]: { ...state[id], publish } });
    if (!publish.ok) fs.appendFileSync(HISTORY_FILE, JSON.stringify({ date: publish.at, status: "publish_failed", id, commit: publish.commit, error: publish.error }) + "\n", { mode: 0o600 });
  } catch (error) {
    console.error(`No se pudo anotar la publicación de ${id || "main"}: ${error.message}`);
  }
  return publish;
}

// Una publicación cortada por un reinicio nunca avisó: change.approved salía después de publishSite. Se avisa una vez al arrancar.
function notifyInterruptedPublishes() {
  const state = loadState();
  const ids = Object.keys(state).filter(id => state[id].status === "approved" && state[id].publish?.error === "Publicación interrumpida" && !state[id].publish.notified);
  for (const id of ids) {
    const ref = state[id].ref ?? null;
    // Un reintento cortado ya tuvo su change.approved al aprobarse: no se repite.
    if (!state[id].publish.retry) notify("change.approved", { id, ref, published: false });
    notify("publish.failed", { id, ref, commit: state[id].publish.commit ?? null, error: "Publicación interrumpida", code: "publish_interrupted" });
    state[id] = { ...state[id], publish: { ...state[id].publish, notified: true } };
  }
  // Sin saveState: renovaría updatedAt y atrasaría la limpieza del aprobado.
  if (ids.length) writeState(state);
  return ids;
}

// El reintento se anota en el último aprobado: es el que está en main.
function lastApprovedId() {
  const approved = Object.entries(loadState()).filter(([, entry]) => entry.status === "approved");
  return approved.sort(([, a], [, b]) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0]?.[0];
}

// A1: /preview y /original solo sirven estos tipos; el resto (.php, .sql, .bak...) da 404.
const MIME_TYPES = {
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf"
};
// .json sí (datos del sitio por fetch), salvo la configuración de herramientas.
// shortcut: lista por nombre conocido; ampliarla si aparecen otros archivos de config en los sitios.
const CONFIG_FILES = /^(package(-lock)?|composer|tsconfig.*|jsconfig|bower|\.?eslintrc|firebase|vercel|netlify|deno)\.json$/i;

// shortcut: rutas absolutas del sitio ("/css/x.css") no funcionan bajo /preview/<id>/; usar un puerto o subdominio por vista previa si los sitios reales las usan.
// <id> es previewIdOf(id), nunca el que aprueba. /original/<id>/ sirve el sitio publicado mientras el cambio está pendiente, para comparar antes y después.
function servePreview(req, res) {
  const { pathname } = new URL(req.url, "http://localhost");
  const [, kind, ...rest] = /^\/(preview|original)\/([a-z0-9-]+)(\/.*)?$/.exec(pathname) || [];
  const match = kind && [null, ...rest];

  let id;
  try {
    const state = match ? loadState() : {};
    id = Object.keys(state).find(key => state[key].status === "pending" && !isExpired(state[key]) && previewIdOf(key) === match[1]);
  } catch (error) {
    // Ruta sin contraseña: el detalle (rutas, estado.json) va al log, no a quien tenga el enlace.
    console.error(error);
    return send(res, 500, { error: authorized(req) ? error.message : "Error interno." });
  }
  if (!id) {
    return send(res, 404, { error: "Vista previa no encontrada." });
  }

  if (!match[2]) {
    res.writeHead(301, { Location: `/${kind}/${match[1]}/` });
    return res.end();
  }

  let root;
  let file;
  try {
    root = fs.realpathSync(kind === "original" ? SITE_DIR : path.join(PREVIEW_DIR, id));
    const requested = decodeURIComponent(match[2]);
    file = fs.realpathSync(
      path.join(root, requested.endsWith("/") ? `${requested}index.html` : requested)
    );
  } catch {
    return send(res, 404, { error: "Archivo no encontrado." });
  }

  // realpath ya resolvió enlaces simbólicos y "..": el archivo debe quedar dentro del worktree y no ser oculto (.git).
  const relative = path.relative(root, file);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).some(part => part.startsWith("."))
  ) {
    return send(res, 404, { error: "Archivo no encontrado." });
  }
  // El sitio vivo puede tener archivos sin versionar o ignorados (notas, backups, config): solo se sirve lo de git.
  // /preview/ no: su worktree lleva subidas nuevas que aún no están en el índice.
  if (kind === "original") {
    try { git(root, "--literal-pathspecs", "ls-files", "--error-unmatch", "--", relative); } catch { return send(res, 404, { error: "Archivo no encontrado." }); }
  }
  // "/preview/<id>/blog" → "blog/": así sirve blog/index.html y sus rutas relativas resuelven bien.
  if (fs.statSync(file).isDirectory() && !pathname.endsWith("/")) {
    res.writeHead(301, { Location: `${pathname}/` });
    return res.end();
  }
  if (!fs.statSync(file).isFile() || !MIME_TYPES[path.extname(file).toLowerCase()] || CONFIG_FILES.test(path.basename(file))) {
    return send(res, 404, { error: "Archivo no encontrado." });
  }

  const headers = {
    "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()],
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // Origen opaco: el JS que escribió el modelo no puede llamar a la API como si fuera el servidor.
    "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups",
    // Un enlace del sitio no debe llevarse a otro dominio la dirección de la vista previa.
    "Referrer-Policy": "no-referrer"
  };
  if (![".html", ".htm", ".css"].includes(path.extname(file).toLowerCase())) return pipeFile(res, file, headers);
  // "/css/x.css" iría a la raíz del agente: se sirve con el prefijo de esta vista previa (el archivo no cambia).
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return send(res, 500, { error: "No se pudo leer el archivo." });
  }
  res.writeHead(200, headers);
  res.end(rootToPrefix(text, `/${kind}/${match[1]}/`));
}

// shortcut: solo atributos HTML y url() de CSS; una ruta "/x" armada en JS sigue yendo a la raíz del agente.
function rootToPrefix(text, prefix) {
  return text
    .replace(/(\s(?:src|href|poster|action|data-[\w-]+)\s*=\s*["']?)\/(?!\/)/gi, `$1${prefix}`)
    .replace(/(\ssrcset\s*=\s*)(["'])([^"']*)\2/gi, (_, attr, quote, set) => attr + quote + set.replace(/(^|,\s*)\/(?!\/)/g, `$1${prefix}`) + quote)
    .replace(/(url\(\s*["']?)\/(?!\/)/gi, `$1${prefix}`);
}


// SVG es texto y puede llevar código: solo se acepta dibujo puro (sin scripts, eventos, HTML incrustado,
// DTD propio (entidades o atributos por defecto) ni enlaces fuera del propio archivo, salvo imágenes data: rasterizadas).
// En CSS, image-set("...") carga sin url() y "\75 rl(" es url( escapado: se rechazan.
// Un DOCTYPE con [...] se reconoce como SVG para avisar que es inseguro, no que no es una imagen.
// Un solo DOCTYPE y cada comentario con un único cierre posible: con más caminos, un archivo de cientos de bytes congela el proceso.
const SVG_START = /^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?(?:<!--(?:(?!-->)[\s\S])*-->\s*)*(?:<!DOCTYPE[^>\[]*(?:\[[^\]]*\]\s*)?>\s*(?:<!--(?:(?!-->)[\s\S])*-->\s*)*)?<svg\b/i;
const UNSAFE_SVG = /<(?:[^\s<>/:]+:)?(?:script|foreignObject|iframe|embed|object|handler|listener)\b|xhtml|<!DOCTYPE(?:(?!<!DOCTYPE)[^>])*\[|javascript:|\son[a-z]+\s*=|@import|(?:xlink:)?href\s*=\s*(?!["']?(?:#|data:image\/(?:png|jpe?g|gif|webp);))|url\(\s*(?!["']?#)|image-set\(|\\|\sattributeName\s*=\s*(?:["']\s*)?(?:[^\s"'>:]+:)?(?:href|on)/i;
// Entidades numéricas ("Dise&#xF1;o" de Illustrator) decodificadas: "&#106;avascript:" queda como javascript: y se detecta.
const decodeNumeric = text => text.replace(/&#x([0-9a-f]+);?|&#(\d+);?/gi, (_, hex, dec) => {
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
});

// Medidas para que el agente ajuste width/height y la imagen no salga deformada; null si no se pueden leer.
function imageSize(b, ext) {
  try {
    if (ext === "png") return [b.readUInt32BE(16), b.readUInt32BE(20)];
    if (ext === "gif") return [b.readUInt16LE(6), b.readUInt16LE(8)];
    if (ext === "ico") return [b[6] || 256, b[7] || 256];
    if (ext === "avif") {
      const ispe = b.indexOf("ispe");
      return ispe > 0 ? [b.readUInt32BE(ispe + 8), b.readUInt32BE(ispe + 12)] : null;
    }
    if (ext === "svg") {
      const root = /<svg\b(?:[^<>"']|"[^"]*"|'[^']*')*>/i.exec(b.toString("utf8"))?.[0] || "";
      const number = name => Number(new RegExp(`\\s${name}\\s*=\\s*(?:["']\\s*)?([\\d.]+)(?:px)?\\s*["'\\s/>]`).exec(root)?.[1]);
      const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(root);
      const size = number("width") && number("height") ? [number("width"), number("height")] : box && [Number(box[1]), Number(box[2])];
      return size?.every(n => n > 0) ? size.map(Math.round) : null;
    }
    if (ext === "webp") {
      const chunk = b.toString("latin1", 12, 16);
      if (chunk === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
      if (chunk === "VP8L") return [1 + (b.readUInt32LE(21) & 0x3fff), 1 + ((b.readUInt32LE(21) >>> 14) & 0x3fff)];
      if (chunk === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
    }
    if (ext === "jpg") {
      // Recorre los segmentos hasta el SOF (C0–CF salvo C4, C8, CC), que guarda alto y ancho.
      // Las fotos de celular verticales guardan la orientación en EXIF (tag 0x0112): 5–8 = girada 90°, ancho y alto se invierten.
      let rotated = false;
      for (let i = 2; i + 9 < b.length; i += 2 + b.readUInt16BE(i + 2)) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1];
        // Un EXIF roto (offset fuera del archivo) no debe costar las medidas del SOF.
        if (marker === 0xe1 && b.toString("latin1", i + 4, i + 10) === "Exif\0\0") try {
          const tiff = i + 10;
          const le = b.toString("latin1", tiff, tiff + 2) === "II";
          const u16 = at => le ? b.readUInt16LE(at) : b.readUInt16BE(at);
          const ifd = tiff + (le ? b.readUInt32LE(tiff + 4) : b.readUInt32BE(tiff + 4));
          for (let k = 0; k < u16(ifd); k++) {
            if (u16(ifd + 2 + k * 12) === 0x0112) rotated = u16(ifd + 2 + k * 12 + 8) >= 5;
          }
        } catch {
          rotated = false;
        }
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          const size = [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
          return rotated ? size.reverse() : size;
        }
      }
    }
  } catch {}
  return null;
}

// Formato por los primeros bytes (sin SVG). HEIC se reconoce solo para saber que era una foto (del iPhone), no se acepta.
function imageType(buffer) {
  const head = buffer.subarray(0, 12);
  const text = head.toString("latin1");
  return (
    head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? "png" :
    head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "jpg" :
    text.startsWith("GIF8") ? "gif" :
    text.startsWith("RIFF") && text.slice(8, 12) === "WEBP" ? "webp" :
    text.slice(4, 8) === "ftyp" && ["avif", "avis"].includes(text.slice(8, 12)) ? "avif" :
    head.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0])) ? "ico" :
    text.slice(4, 8) === "ftyp" && ["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].includes(text.slice(8, 12)) ? "heic" :
    null
  );
}

// El tipo sale de los primeros bytes, no del nombre.
function parseImage(image) {
  if (typeof image?.base64 !== "string") {
    throw httpError(400, "Cada imagen debe traer base64 en texto.");
  }

  const buffer = Buffer.from(image.base64, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw Object.assign(httpError(400, `Cada imagen debe pesar menos de ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`), { skippable: true });
  }

  let ext = imageType(buffer);
  if (ext === "heic") ext = null;

  if (!ext && SVG_START.test(buffer.toString("utf8"))) {
    const svgText = decodeNumeric(buffer.toString("utf8"));
    // Se revisa como UTF-8: otro encoding declarado (ISO-2022-JP cambia de juego con ESC) o bytes de control harían que el navegador lea otra cosa.
    const otherEncoding = /<\?xml[^<>]*\bencoding\s*=\s*["']?(?!["'])(?!(?:utf-?8|us-ascii)["'\s?])/i.test(svgText) || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(svgText);
    // El navegador ignora tabs y saltos dentro de una URL: "java&#x09;script:" sigue siendo javascript:.
    if (otherEncoding || UNSAFE_SVG.test(svgText) || /javascript:/i.test(svgText.replace(/&(?:tab|newline);|[\t\n\r]/gi, ""))) {
      throw httpError(400, "El SVG trae scripts, eventos o enlaces externos; expórtalo como dibujo simple o súbelo como PNG.");
    }
    ext = "svg";
  }

  if (!ext) throw Object.assign(httpError(400, "Solo se aceptan imágenes PNG, JPG, GIF, WEBP, AVIF, ICO o SVG."), { skippable: true });
  const size = imageSize(buffer, ext);
  // El SVG es vectorial: un viewBox grande es normal.
  // shortcut: sin medidas legibles (null) se acepta, y un JPG con relleno, un AVIF en mosaico o un ICO con un PNG dentro pueden declarar menos de lo que miden; decodificar la imagen si llegan así.
  if (ext !== "svg" && size && (Math.max(...size) > MAX_IMAGE_SIDE || size[0] * size[1] > MAX_IMAGE_PIXELS)) {
    throw httpError(400, "Cada imagen debe tener como máximo 40 megapíxeles y 10.000 px por lado.");
  }
  return { buffer, ext, name: attachmentName(image), size };
}

// El nombre original solo orienta al agente ("logo.png"): se limpia para que no altere el prompt.
const attachmentName = image => typeof image?.name === "string" ? image.name.replace(/[^\p{L}\p{N} ._-]/gu, "").slice(0, 60) : "";

// Acepta "images": [...] (hasta MAX_IMAGES) o la forma antigua "image": {...}.
function parseImages(data) {
  return imageList(data).map(parseImage);
}

function imageList(data) {
  const list = data.images ?? (data.image == null ? [] : [data.image]);
  if (!Array.isArray(list) || list.length > MAX_IMAGES) {
    throw httpError(400, `Envía hasta ${MAX_IMAGES} imágenes en "images".`);
  }
  return list;
}

// Un correo trae el PDF o el Word junto a la foto: lo que no es imagen se salta con una nota en vez de rechazar el pedido;
// solo si no quedó ninguna y el pedido habla de una imagen sigue el 400 de siempre. Una foto grande o HEIC da el 400
// aunque haya otras: si no, el modelo usaría otra imagen del correo (la firma) en su lugar.
function parseAttachments(data, instruction) {
  const images = [];
  const skipped = [];
  let firstError = null;
  imageList(data).forEach((image, i) => {
    try {
      images.push(parseImage(image));
    } catch (error) {
      // Sin nombre no es un adjunto de correo sino "la imagen" que manda la integración: sigue el 400 de siempre (testBranchPreview).
      if (!error.skippable || typeof image?.name !== "string") throw error;
      // Por bytes o por nombre, sin importar el tamaño: un PDF de 5 MB se salta, una foto de 5 MB no.
      const buffer = Buffer.from(image.base64, "base64");
      if (imageType(buffer) || SVG_START.test(buffer.toString("utf8")) || /\.(jpe?g|png|gif|webp|avif|ico|svg|heic|heif)$/i.test(image.name.trim())) throw error;
      firstError ??= error;
      skipped.push(`El adjunto ${attachmentName(image) || i + 1} no se usó: solo se aceptan imágenes (PNG, JPG, GIF, WebP, AVIF, ICO o SVG) de hasta 2 MB.`);
    }
  });
  if (!images.length && firstError && mentionsImage(instruction)) throw firstError;
  return { images, skipped };
}


let changeInProgress = false;
// Cambio directo en curso ({ siteDir, uploads, removeUploads, backupPath, originalFiles }): lo que SIGTERM debe deshacer.
let activeChange = null;

async function withLock(task) {
  if (changeInProgress) {
    const error = new Error("Ya hay un cambio en curso.");
    error.code = "CHANGE_IN_PROGRESS";
    throw error;
  }

  changeInProgress = true;

  try {
    return await task();
  } finally {
    changeInProgress = false;
  }
}

// Tope total de un cambio, desde que toma el candado: cada llamada a Ollama tiene el suyo, pero juntas pueden pasar de 2 horas.
const CHANGE_TIMEOUT_MS = (() => {
  const raw = process.env.AGENT_CHANGE_TIMEOUT_MS;
  const ms = Number(raw);
  // Fuera de este rango setTimeout usa 1 ms y cancelaría todos los cambios al instante.
  if (ms > 0 && ms <= 2 ** 31 - 1) return ms;
  if (raw) console.warn(`AGENT_CHANGE_TIMEOUT_MS=${raw} no es un número entre 1 y 2147483647 ms: se ignora y se usan 20 min.`);
  return 20 * 60 * 1000;
})();

function handleChange(instruction, images = [], id = undefined) {
  return withLock(async () => {
    // Al vencer se aborta el trabajo y el error sube por los catch que restauran; el candado se suelta cuando terminan.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(Object.assign(
      new Error(`El cambio tardó más de ${CHANGE_TIMEOUT_MS / 60000} minutos y se canceló`), { code: "CHANGE_TIMEOUT" }
    )), CHANGE_TIMEOUT_MS);
    change.signal = controller.signal;
    try {
      // await: sin él, el finally correría antes de terminar el cambio.
      if (isGitRoot(SITE_DIR)) return await changeInBranch(instruction, images, id);
      // Sin git no hay vista previa ni aprobación: publicar directo solo si se pidió explícitamente.
      if (process.env.AGENT_DIRECT_MODE !== "1") {
        throw httpError(409, "El sitio necesita un repo git para vista previa y aprobación");
      }
      return { ...(await performChange(instruction, SITE_DIR, images)), direct: true };
    } finally {
      clearTimeout(timer);
      change.signal = undefined;
    }
  });
}

// Lo que puede fallar antes de empezar falla aquí (mismo código de siempre); el resto corre en segundo plano y su
// resultado (lo que antes devolvía POST, con httpStatus) queda en estado.json para GET /api/change/<id>.
// Un proxy o túnel corta a los 60-100 s y el flujo tarda minutos.
// modelInstruction: lo que recibe el modelo si no es el pedido entero (pedido mixto con una parte imposible).
function startChange(instruction, images, base, ref, rawInstruction, skippedNotes = [], modelInstruction = instruction) {
  if (changeInProgress) {
    throw Object.assign(new Error("Ya hay un cambio en curso."), { code: "CHANGE_IN_PROGRESS" });
  }
  if (isGitRoot(SITE_DIR)) {
    assertSiteCommitted();
    // Sin Retry-After: no se arregla solo, lo resuelve una persona.
    if (siteConflict) throw Object.assign(httpError(409, SITE_CONFLICT), { code: "site_conflict" });
  } else if (process.env.AGENT_DIRECT_MODE !== "1") throw httpError(409, "El sitio necesita un repo git para vista previa y aprobación");

  const id = newChangeId();
  const started = Date.now();
  const seconds = () => Math.round((Date.now() - started) / 1000);
  // limitations en el estado: si el proceso muere, el aviso "interrupted" aún las lleva.
  saveState(id, { status: "running", instruction, ref, limitations: skippedNotes, ...(rawInstruction ? { rawInstruction } : {}) });
  // Para no repetir DISK_FULL si el manejador de error ya lo mandó y luego falla también el saveState final.
  let diskFullSent = false;
  // handleChange toma el candado sin esperar (withLock no hace await antes): no cabe otro cambio entre medio.
  handleChange(modelInstruction, images, id).then(result => {
    if (skippedNotes.length) result.limitations = [...skippedNotes, ...(result.limitations || [])];
    if (result.previewPath) {
      result.previewUrl = `${base}${result.previewPath}`;
      result.reviewUrl = `${base}${result.reviewPath}`;
    }
    // Si quedó en vista previa, changeInBranch ya lo guardó como "pending" (lo que ve la página de revisión).
    const took = seconds();
    // El historial antes que saveState: si estado.json falla, el fallo igual queda anotado.
    if (!result.success) logFailure(id, instruction, result.error || result.message || "", took);
    // Antes de saveState para no perder el aviso si estado.json falla; el fetch sale después igual (es asíncrono).
    if (result.status === "pending_approval") {
      notify("change.pending", { id, ref: ref ?? null, instruction, explanation: result.explanation || "", reviewUrl: result.reviewUrl, previewUrl: result.previewUrl, expiresAt: result.expiresAt, limitations: result.limitations || [], completedTasks: result.completedTasks || [] });
    } else if (!result.success) {
      notify("change.not_possible", { id, ref: ref ?? null, instruction, message: brief(result.message || result.error), code: result.status || "not_possible", limitations: result.limitations || [], completedTasks: result.completedTasks || [] });
    } else {
      // Ya cumplido o modo directo: sin este aviso el integrador nunca sabría que terminó.
      notify("change.finished", { id, ref: ref ?? null, instruction, status: result.status || (result.direct ? "applied" : "finished"), message: brief(result.message || ""), limitations: result.limitations || [], completedTasks: result.completedTasks || [] });
    }
    saveState(id, { ...(result.status === "pending_approval" ? {} : { status: "finished" }), finishedAt: new Date().toISOString(), result: { ...result, seconds: took, httpStatus: result.success ? 200 : 422 } });
  }, error => {
    if (!error.status) console.error(error);
    const took = seconds();
    logFailure(id, instruction, error.message, took);
    diskFullSent = error.code === "ENOSPC";
    // Disco lleno a mitad del cambio (estado, respaldo, vista previa): un code estable en vez del ENOSPC de Node.
    notify("change.failed", { id, ref: ref ?? null, instruction, error: brief(error.message), code: diskFullSent ? "DISK_FULL" : error.code || "failed", limitations: skippedNotes });
    saveState(id, { status: "failed", finishedAt: new Date().toISOString(), result: { success: false, applied: false, error: error.message, limitations: skippedNotes, seconds: took, httpStatus: error.status || 500 } });
  }).catch(error => {
    console.error(`No se pudo guardar el resultado del cambio ${id}: ${error.message}`);
    // shortcut: tras un change.pending/finished/not_possible llega un segundo evento final; el estado quedaría "running" sin él. Guardar el final fuera de estado.json si estorba.
    if (error.code === "ENOSPC" && !diskFullSent) notify("change.failed", { id, ref: ref ?? null, instruction, error: "Sin espacio en disco.", code: "DISK_FULL", limitations: skippedNotes });
  });
  return id;
}


// Reintento único del webhook; las pruebas lo bajan con AGENT_NOTIFY_RETRY_MS.
const NOTIFY_RETRY_MS = Number(process.env.AGENT_NOTIFY_RETRY_MS) || 30000;

// Aviso por webhook (n8n, Make, Zapier → correo o WhatsApp). Fire-and-forget: nunca se espera ni lanza, así un webhook
// caído o lento no falla, retrasa ni cambia un cambio. Firma HMAC-SHA256 del cuerpo si hay AGENT_NOTIFY_SECRET.
function notify(event, data) {
  const url = process.env.AGENT_NOTIFY_URL;
  if (!url) return;
  const body = JSON.stringify({ event, id: data.id, at: new Date().toISOString(), ...data });
  const headers = { "Content-Type": "application/json" };
  if (process.env.AGENT_NOTIFY_SECRET) {
    headers["X-Agente-Firma"] = `sha256=${crypto.createHmac("sha256", process.env.AGENT_NOTIFY_SECRET).update(body).digest("hex")}`;
  }
  const post = () => fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10000) }).then(response => {
    if (!response.ok) throw new Error(`El webhook respondió ${response.status}.`);
  });
  const retry = () => new Promise(resolve => setTimeout(resolve, NOTIFY_RETRY_MS).unref()).then(post);
  Promise.resolve().then(post).catch(retry).catch(error => {
    const message = error.name === "TimeoutError" ? "El webhook no respondió en 10 s." : error.cause?.message || error.message;
    console.error(`No se pudo avisar ${event} de ${data.id || "main"}: ${message}`);
    try {
      fs.appendFileSync(HISTORY_FILE, JSON.stringify({ date: new Date().toISOString(), status: "notify_failed", event, id: data.id, error: message }) + "\n", { mode: 0o600 });
    } catch {}
  });
}

// El webhook sale a un servicio externo: solo la frase antes del primer ": " (el detalle puede traer líneas de archivos
// del sitio o JSON de Ollama; queda en historial.jsonl y en los logs) y sin rutas absolutas del servidor.
// shortcut: quita cualquier "/a/b" tras espacio o comilla, también un texto con barras; acotarlo si molesta en los avisos.
function brief(text) {
  return String(text ?? "").split(/:\s/)[0].replace(/(^|[\s"'(=])\/[^\s"')]+/g, "$1…").slice(0, 200);
}

// historial.jsonl solo recibía aprobados y rechazados; los fallos quedaban solo en los logs de systemd.
function logFailure(id, instruction, error, seconds) {
  try {
    fs.appendFileSync(HISTORY_FILE, JSON.stringify({ date: new Date().toISOString(), id, status: "failed", instruction, error, seconds }) + "\n", { mode: 0o600 });
  } catch (writeError) {
    console.error(`No se pudo anotar el fallo de ${id} en el historial: ${writeError.message}`);
  }
}

// Pasado el tope total (más 2 min para restaurar), el cambio debió cancelarse solo: si sigue, la cancelación no funcionó.
const STUCK_CHANGE_MS = CHANGE_TIMEOUT_MS + 2 * 60 * 1000;
// Uno o dos fallos pueden ser la solicitud; tres seguidos suelen ser el agente o Ollama.
const MAX_CONSECUTIVE_FAILURES = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

// 1 GB por defecto; configurable para máquinas (CI, laptops) con poco /tmp.
const MIN_FREE_BYTES = Number(process.env.AGENT_MIN_FREE_BYTES) || 1024 ** 3;

// Para un monitor externo: solo /api/tags (nunca gemma) y como mucho ~3 s.
async function healthReport() {
  const started = Date.now();
  const ollama = { ok: false };
  try {
    const response = await fetch(OLLAMA_URL.replace(/\/api\/chat$/, "/api/tags"), { signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`Ollama respondió ${response.status}.`);
    const { models = [] } = await response.json();
    // "gemma4" se instala como "gemma4:latest".
    ollama.ok = models.some(model => model.name === MODEL || model.name === `${MODEL}:latest`);
    if (!ollama.ok) ollama.error = `El modelo ${MODEL} no está instalado en Ollama.`;
  } catch (error) {
    ollama.error = error.name === "TimeoutError" ? "Ollama no respondió en 3 s." : error.message;
  }
  ollama.ms = Date.now() - started;

  const site = { ok: true };
  try {
    fs.accessSync(SITE_DIR, fs.constants.W_OK);
  } catch (error) {
    Object.assign(site, { ok: false, error: error.code === "ENOENT" ? "La carpeta del sitio no existe." : "La carpeta del sitio no se puede escribir." });
  }
  // Solo informativo (sin 503): con conflicto el agente sigue sano, pero no acepta cambios nuevos.
  try { site.head = isGitRoot(SITE_DIR) ? git(SITE_DIR, "rev-parse", "HEAD") : null; } catch { site.head = null; }
  site.conflicto = siteConflict;

  const change = { running: changeInProgress };
  let entries = [];
  try {
    entries = Object.entries(loadState()).map(([id, entry]) => ({ id, ...entry, time: Date.parse(entry.updatedAt) }));
  } catch {
    // Sin la ruta: loadState la incluye y está fuera de siteDirectory.
    change.error = "estado.json está dañado.";
  }
  const running = entries.filter(entry => entry.status === "running").sort((a, b) => b.time - a.time)[0];
  if (changeInProgress && running) Object.assign(change, { id: running.id, seconds: Math.round((Date.now() - running.time) / 1000) });

  // Inglés o vago se responde sin intentar nada: ni fallo ni éxito.
  const recent = entries.filter(entry => Date.now() - entry.time < DAY_MS && !["not_spanish", "needs_details"].includes(entry.result?.status));
  const last24h = Object.fromEntries(["finished", "failed", "approved", "rejected", "pending"].map(status => [status, recent.filter(entry => entry.status === status).length]));
  const seconds = recent.map(entry => entry.result?.seconds).filter(Number.isFinite);
  last24h.avgSeconds = seconds.length ? Math.round(seconds.reduce((a, b) => a + b, 0) / seconds.length) : null;
  // Fallo = error técnico (excepción del agente, Ollama o Playwright: status failed, o un 5xx/error en el resultado); un
  // "no se pudo" legítimo (model_loop, not_satisfied, revisión rechazada) vuelve como finished con 422 y no cuenta.
  const failed = entry => entry.status === "failed" || entry.result?.httpStatus >= 500 || Boolean(entry.result?.error);
  // Por cuándo terminó: aprobar o rechazar un pendiente viejo renueva updatedAt y cortaría la racha.
  const finished = entry => Date.parse(entry.finishedAt ?? entry.updatedAt);
  const ended = recent.filter(entry => entry.status !== "running").sort((a, b) => finished(b) - finished(a));
  const firstOk = ended.findIndex(entry => !failed(entry));
  last24h.consecutiveFailures = firstOk === -1 ? ended.length : firstOk;

  // Solo informativo, sin 503: un hosting caído no es el agente caído. Sin la salida del comando (puede traer rutas del servidor).
  // El marcador "Publicación interrumpida" de la que está en curso no es un fallo.
  // shortcut: mientras corre, lastOk/lastAt salen de la publicación anterior de otro cambio (el marcador pisa la de este id), guardar la previa si confunde.
  const lastPublish = entries.map(entry => entry.publish).filter(entry => entry && entry.at !== publishing?.at).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  // Sin comando de publicación (piloto) el agente aprueba en main y el equipo publica a mano.
  const publish = { configured: Boolean(process.env.AGENT_PUBLISH_CMD), ...(!process.env.AGENT_PUBLISH_CMD && { pilot: "modo piloto: no publica" }), lastOk: lastPublish?.ok ?? null, lastAt: lastPublish?.at ?? null };
  if (publishing) publish.running = true;
  if (lastPublish?.error) publish.lastError = String(lastPublish.error).slice(0, 200);

  // Los respaldos con .retirados no caducan (pruneBackups): crecen hasta que alguien los revise y borre a mano.
  let retired = 0;
  try { retired = fs.readdirSync(BACKUP_DIR).filter(name => fs.existsSync(path.join(BACKUP_DIR, name, ".retirados"))).length; } catch { /* sin carpeta de respaldos aún */ }
  const backups = { withRetired: retired };

  // Sin disco, estado.json, respaldos y vistas previas fallan a mitad de un cambio; si statfs no está, se omite el chequeo.
  let disk;
  try {
    const { bavail, bsize } = fs.statfsSync(SITE_DIR);
    disk = { freeBytes: bavail * bsize };
    if (disk.freeBytes < MIN_FREE_BYTES) disk.error = "Queda poco espacio en disco";
  } catch { /* carpeta del sitio ausente: ya lo marca checks.site */ }

  const stuck = change.running && change.seconds * 1000 > STUCK_CHANGE_MS;
  const ok = ollama.ok && site.ok && !change.error && !disk?.error && !stuck && last24h.consecutiveFailures < MAX_CONSECUTIVE_FAILURES;
  return { ok, model: MODEL, siteDirectory: SITE_DIR, editOnly: EDIT_ONLY, checks: { ollama, site, change, publish, backups, ...(disk && { disk }) }, last24h };
}

// Contraseña del operador: Basic (el navegador la pide sola en el chat) o Bearer (el sistema de tickets).
function authorized(req) {
  if (!AGENT_TOKEN) return true;
  const [scheme, value = ""] = (req.headers.authorization || "").split(" ");
  const given = scheme === "Bearer" ? value
    : scheme === "Basic" ? Buffer.from(value, "base64").toString("utf8").split(":").slice(1).join(":")
    : "";
  const hash = text => crypto.createHash("sha256").update(text).digest();
  return crypto.timingSafeEqual(hash(given), hash(AGENT_TOKEN));
}

const server = http.createServer(async (req, res) => {
  // Anti DNS rebinding: un dominio ajeno que apunte a 127.0.0.1 llega con su propio Host.
  const { port } = server.address();
  if (![`127.0.0.1:${port}`, `localhost:${port}`, PUBLIC_URL?.host].includes(req.headers.host)) {
    return send(res, 403, { error: "Host no permitido." });
  }
  // Sin contraseña todo pasa como autorizado: tras un proxy o túnel cualquiera de internet sería el operador.
  // nginx reenvía en HTTP/1.0 por defecto y sin cabeceras de proxy; curl, navegadores y Node usan 1.1.
  if (!AGENT_TOKEN && (["x-forwarded-for", "x-real-ip", "forwarded", "cf-connecting-ip", "via"].some(name => req.headers[name]) || req.httpVersion === "1.0")) {
    return send(res, 403, { error: "Sin AGENT_TOKEN solo se acepta acceso local." });
  }

  // Revisión, vista previa y aprobar/rechazar quedan abiertas: las protege el id secreto del enlace del cliente.
  const operatorRoute = req.url === "/" || req.url === "/api/health" || req.url === "/api/files" || req.url === "/api/change" || req.url === "/api/publish";
  if (operatorRoute && !authorized(req)) {
    res.setHeader("WWW-Authenticate", 'Basic realm="Agente", charset="UTF-8"');
    return send(res, 401, { error: "Falta la contraseña del agente." });
  }

  if (req.method === "GET" && req.url === "/api/health") {
    const report = await healthReport();
    return send(res, report.ok ? 200 : 503, report);
  }

  if (req.method === "GET" && req.url === "/") {
    return pipeFile(res, path.join(__dirname, "chat.html"), { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "DENY" });
  }

  if (req.method === "GET" && req.url === "/api/files") {
    try {
      return send(res, 200, { files: Object.keys(readSite()) });
    } catch (error) {
      return send(res, 500, { error: error.message });
    }
  }

  // Anti-CSRF: los navegadores siempre mandan Origin en un POST; solo se acepta el propio servidor.
  if (req.method === "POST" && req.headers.origin && ![`http://${req.headers.host}`, PUBLIC_URL?.origin].includes(req.headers.origin)) {
    return send(res, 403, { success: false, error: "Origen no permitido." });
  }

  if (req.method === "GET" && req.url === "/logo.png") {
    return pipeFile(res, path.join(__dirname, "logo.png"), { "Content-Type": "image/png", "Cache-Control": "max-age=86400" });
  }

  if (req.method === "GET" && (req.url.startsWith("/preview/") || req.url.startsWith("/original/"))) {
    return servePreview(req, res);
  }

  const review = /^\/review\/([a-z0-9-]+)$/.exec(req.url);
  if (req.method === "GET" && review) {
    // La página sale igual con 404 (dice "No encontramos este cambio"); con estado.json dañado, la API da el error.
    let known = true;
    try { known = Boolean(loadState()[review[1]]); } catch {}
    return pipeFile(res, path.join(__dirname, "review.html"), {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Nadie puede incrustar la página y engañar al cliente para que pulse "Aceptar".
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer"
    }, known ? 200 : 404);
  }

  const changeStatus = /^\/api\/change\/([a-z0-9-]+)$/.exec(req.url);
  if (req.method === "GET" && changeStatus) {
    try {
      const id = changeStatus[1];
      const state = loadState();
      const entry = state[id];
      if (!entry) return send(res, 404, { error: "Cambio no encontrado." });
      const status = isExpired(entry) ? "expired" : entry.status;
      const publishingNow = publishing?.id === id;
      // Una subida correcta posterior (p. ej. el reintento de /api/publish) también lo publicó: main solo avanza.
      // Sin error ni output: el cliente nunca ve el error técnico.
      const published = status !== "approved" || !entry.publish || publishingNow ? null
        : entry.publish.ok || Object.values(state).some(other => other.publish?.ok && Date.parse(other.publish.at) > Date.parse(entry.publish.at));
      // Sin AGENT_PUBLISH_CMD (piloto) la página de revisión no promete publicar.
      const publishes = Boolean(process.env.AGENT_PUBLISH_CMD);
      // Un enlace viejo reenviado no expone el pedido ni lo hecho; con contraseña o token se ve todo.
      // "!(… <=)" para que una entrada sin updatedAt (ageMs NaN) también se recorte.
      if (!authorized(req) && status !== "pending" && status !== "running" && !(ageMs(entry) <= CLIENT_VIEW_TTL_MS)) {
        return send(res, 200, { id, status, published, publishing: publishingNow, publishes });
      }
      return send(res, 200, {
        id,
        // Para /preview/ y /original/, que solo existen mientras está pendiente.
        previewId: status === "pending" ? previewIdOf(id) : null,
        status,
        published,
        publishing: publishingNow,
        publishes,
        instruction: entry.instruction,
        ref: entry.ref ?? null,
        explanation: entry.explanation || "",
        modifiedFiles: entry.modifiedFiles || [],
        reason: entry.reason || null,
        // Lo no hecho también para el cliente (sin contraseña): result solo lo ve el equipo.
        limitations: entry.result?.limitations || entry.limitations || [],
        completedTasks: entry.result?.completedTasks || [],
        // Lo que antes devolvía POST /api/change (previewUrl, reviewUrl, error...); null mientras está "running".
        result: authorized(req) ? entry.result || null : null,
        expiresAt: status === "pending" ? new Date(Date.parse(entry.updatedAt) + PENDING_TTL_MS).toISOString() : null,
        // La página pone el contador en rojo según el plazo real (AGENT_PENDING_TTL_MS), no un fijo de 24 h.
        ttlMs: status === "pending" ? PENDING_TTL_MS : null,
        // El código exacto que entraría al sitio: el sandbox solo protege la vista previa, no el sitio real.
        // Las imágenes subidas (un SVG pesa megas) se listan en vez de volcarlas al diff.
        // Solo para el equipo (con contraseña, o en local sin AGENT_TOKEN): al cliente el código lo confunde.
        diff: status === "pending" && authorized(req)
          ? [
              ...git(SITE_DIR, "diff", "--name-only", `HEAD...${entry.branch}`, "--", "assets/uploads")
                .split("\n").filter(Boolean).map(file => `Imagen subida: ${file}`),
              git(SITE_DIR, "diff", `HEAD...${entry.branch}`, "--", ".", ":(exclude)assets/uploads")
            ].filter(Boolean).join("\n").slice(0, 200000)
          : null
      });
    } catch (error) {
      console.error(error);
      return send(res, 500, { error: authorized(req) ? error.message : "Error interno." });
    }
  }

  const decision = /^\/api\/change\/([a-z0-9-]+)\/(approve|reject)$/.exec(req.url);
  if (req.method === "POST" && decision) {
    try {
      // Motivo de rechazo opcional ({ reason }): lo mostrará el ticket.
      let reason = "";
      if (decision[2] === "reject") {
        const tooLarge = { success: false, error: "El motivo es demasiado largo." };
        if (Number(req.headers["content-length"]) > 4000) return sendTooLarge(req, res, tooLarge);
        const chunks = [];
        let size = 0;
        // destroyOnReturn: false: salir del bucle no corta el socket antes de que salga el 413.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > 4000) return sendTooLarge(req, res, tooLarge);
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        try {
          reason = raw ? JSON.parse(raw).reason ?? "" : "";
        } catch {
          return send(res, 400, { success: false, error: "El cuerpo debe ser JSON válido." });
        }
        if (typeof reason !== "string" || reason.length > 1000) {
          return send(res, 400, { success: false, error: "El motivo debe ser texto de hasta 1000 caracteres." });
        }
        reason = reason.trim();
      }
      return send(res, 200, await withLock(() => decideChange(decision[1], decision[2], reason)));
    } catch (error) {
      // Solo los status de httpError: un fallo de execFileSync trae el código de salida de git (128 colgaría al cliente).
      const status = error.status >= 400 && error.status < 600 ? error.status : (error.code === "CHANGE_IN_PROGRESS" ? 409 : 500);
      // Los 4xx los muestra review.html; un 5xx sin contraseña solo dice que falló.
      if (status >= 500) console.error(error);
      // Aprobar falló pero el cambio sigue pendiente: sin este aviso el integrador no sabría que debe actuar.
      if (decision[2] === "approve" && (["site_uncommitted", "detached_head", "site_changed"].includes(error.code) || status >= 500)) {
        // Solo si sigue pendiente: un 500 tras el merge o con estado.json corrupto no es "aprobar falló".
        try {
          const entry = loadState()[decision[1]];
          if (entry?.status === "pending") notify("change.approve_failed", { id: decision[1], ref: entry.ref ?? null, code: status >= 500 ? "git_error" : error.code, message: brief(error.message) });
        } catch {}
      }
      return send(res, status, { success: false, error: status >= 500 && !authorized(req) ? "Error interno." : error.message }, busy(error));
    }
  }

  // Reintento del operador tras arreglar el hosting: sube el main actual.
  if (req.method === "POST" && req.url === "/api/publish") {
    if (!process.env.AGENT_PUBLISH_CMD) return send(res, 400, { success: false, error: "AGENT_PUBLISH_CMD no está configurada." });
    try {
      // Bajo el candado: no sube un main a mitad de una aprobación ni ediciones a mano sin commit.
      const publish = await withLock(async () => {
        if (isGitRoot(SITE_DIR)) assertSiteCommitted();
        return publishSite(lastApprovedId(), true);
      });
      return send(res, publish.ok ? 200 : 502, { success: publish.ok, published: publish.ok, error: publish.error, output: publish.output });
    } catch (error) {
      return send(res, error.status >= 400 && error.status < 600 ? error.status : (error.code === "CHANGE_IN_PROGRESS" ? 409 : 500), { success: false, error: error.message }, busy(error));
    }
  }

  if (req.method !== "POST" || req.url !== "/api/change") {
    return send(res, 404, { error: "Ruta no encontrada." });
  }

  // Con el candado tomado no se lee el body (hasta MAX_REQUEST_BYTES de imágenes) para nada; mismo 409 que startChange.
  // Por eso reenviar un ref mientras corre su propio cambio da este 409 y no { duplicate: true }: basta reintentar tras Retry-After.
  if (changeInProgress) {
    req.resume();
    return send(res, 409, { success: false, applied: false, code: "CHANGE_IN_PROGRESS", error: "Ya hay un cambio en curso." }, RETRY_AFTER);
  }
  const tooLarge = { error: "La solicitud es demasiado grande." };
  if (Number(req.headers["content-length"]) > MAX_REQUEST_BYTES) return sendTooLarge(req, res, tooLarge);

  try {
    // Buffers juntos: un carácter UTF-8 partido entre dos trozos no se corrompe.
    const chunks = [];
    let size = 0;
    // destroyOnReturn: false: salir del bucle no corta el socket antes de que salga el 413.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        return sendTooLarge(req, res, tooLarge);
      }
    }

    let data;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(res, 400, { error: "El cuerpo debe ser JSON válido." });
    }
    const badInstruction = { error: "Envía una instrucción de texto de hasta 3000 caracteres." };
    // Tope crudo más alto: un correo trae saludo, firma e hilo citado; los 3000 se aplican al pedido ya limpio.
    if (
      typeof data?.instruction !== "string" ||
      !data.instruction.trim() ||
      data.instruction.length > 10000
    ) {
      return send(res, 400, badInstruction);
    }
    const ticket = cleanTicket(data.instruction);
    const instruction = ticket.text.trim();
    if (instruction.length > 3000) return send(res, 400, badInstruction);
    const rawInstruction = ticket.cleaned ? data.instruction : undefined;

    const ref = data.ref;
    if (ref !== undefined && (typeof ref !== "string" || !ref || ref.length > 200 || /[\u0000-\u001f\u007f]/.test(ref))) {
      return send(res, 400, { error: "ref debe ser texto de hasta 200 caracteres." });
    }

    const { images, skipped } = parseAttachments(data, instruction);
    // Reenvío del mismo ticket (reintento del integrador): devuelve el cambio vivo o hecho; fallido, caducado o rechazado se repite.
    const state = ref === undefined ? {} : loadState();
    // Un "finished" sin éxito (not_possible) se puede reintentar igual que un failed.
    // Un "running" sin candado es un cambio cuyo estado final no se pudo guardar: no debe bloquear el ref.
    const previous = Object.keys(state).find(key => state[key].ref === ref && ["running", "pending", "approved", "finished"].includes(state[key].status) && (state[key].status !== "finished" || state[key].result?.success) && (state[key].status !== "running" || changeInProgress) && !isExpired(state[key]));
    if (previous) return send(res, 200, { id: previous, statusUrl: `/api/change/${previous}`, duplicate: true });
    // Se responde sin tomar el candado ni anotar fallo (no cuenta en health); como "finished" sin éxito, el mismo ref se puede reenviar.
    const english = isEnglish(instruction);
    const vague = english ? null : vagueRequest(instruction, images.length > 0);
    if (english || vague) {
      const id = newChangeId();
      const message = vague ? vague.message : "Escribe el pedido en español, por favor.";
      const status = vague ? "needs_details" : "not_spanish";
      saveState(id, { status: "finished", instruction, ref, ...(rawInstruction ? { rawInstruction } : {}), finishedAt: new Date().toISOString(), result: { success: false, applied: false, status, message, ...(vague ? { example: vague.example } : {}), limitations: skipped, httpStatus: 422 } });
      if (vague) notify("change.needs_details", { id, ref: ref ?? null, instruction, message, example: vague.example, limitations: skipped });
      else notify("change.not_possible", { id, ref: ref ?? null, instruction, message, code: "not_spanish", limitations: skipped });
      return send(res, 202, { id, statusUrl: `/api/change/${id}` });
    }
    // Con la parte imposible mezclada el modelo tampoco hacía la posible: solo recibe esta y la otra se avisa.
    const split = splitImpossible(instruction);
    const notes = (split?.impossible || []).map(text => `No se hizo: "${text}". El agente solo edita lo que ya existe; agregar secciones o bloques nuevos no se puede.`);
    // Aquí y no en runChange: la rama de la vista previa sale de HEAD, que ya debe traer lo de los devs.
    await syncSite();
    const id = startChange(instruction, images, PUBLIC_URL?.origin || `http://${req.headers.host}`, ref, rawInstruction, [...notes, ...skipped], split?.possible);
    return send(res, 202, { id, statusUrl: `/api/change/${id}` });
  } catch (error) {
    if (error.code === "CHANGE_IN_PROGRESS") {
      return send(res, 409, {
        success: false,
        applied: false,
        code: error.code,
        error: error.message
      }, RETRY_AFTER);
    }

    if (error.status) {
      return send(res, error.status, { success: false, applied: false, ...(error.code && { code: error.code }), error: error.message });
    }

    console.error(error);
    return send(res, 500, {
      success: false,
      applied: false,
      error: error.message
    });
  }
});

// El candado changeInProgress vive en memoria: dos servidores sobre el mismo sitio no se verían.
// Tras SIGKILL o un corte de luz el pid del agente muerto puede tenerlo otro proceso: se mira si es un agente.
function claimPidFile() {
  const pidFile = path.join(PREVIEW_DIR, "agente.pid");
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  // Vistas previas, estado y respaldos solo para el usuario del servicio; el sitio sigue con la umask normal.
  for (const dir of [PREVIEW_DIR, BACKUP_DIR]) {
    try {
      fs.chmodSync(dir, 0o700);
    } catch (error) {
      // Una carpeta de otro usuario o en un disco sin permisos POSIX (vfat, SMB) no impide arrancar.
      console.warn(`No se pudo dejar ${dir} solo para este usuario (chmod 700): ${error.code || error.message}. Otros usuarios podrían leer las vistas previas o los respaldos.`);
    }
  }

  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, "utf8")) : NaN;
  if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
    let isAgent = true;
    try {
      process.kill(pid, 0); // solo comprueba si el proceso existe
    } catch (error) {
      // EPERM: el proceso es de otro usuario, y un agente nuestro corre con el nuestro.
      if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
      isAgent = false;
    }
    // Sin /proc (macOS) o sin permiso para leerlo se bloquea: peor dos agentes sobre el mismo sitio que no arrancar.
    if (isAgent && fs.existsSync("/proc/self/cmdline")) {
      try {
        const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
        // Cualquier agente/server.js cuenta (otra copia o un enlace), pero solo si trabaja sobre nuestro PREVIEW_DIR.
        const script = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")
          .filter((arg) => arg !== "").map((arg) => path.resolve(cwd, arg))
          .find((arg) => arg === __filename || arg.endsWith(`${path.sep}agente${path.sep}server.js`));
        const envDir = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")
          .find((entry) => entry.startsWith("AGENT_PREVIEW_DIR="))?.slice("AGENT_PREVIEW_DIR=".length);
        isAgent = Boolean(script) && path.resolve(cwd, envDir || path.join(script, "..", "..", "previews")) === PREVIEW_DIR;
      } catch (error) {
        if (error.code === "ENOENT") isAgent = false; // murió entretanto
      }
    }
    if (isAgent) {
      throw new Error(`Ya hay otro agente (pid ${pid}) trabajando sobre ${SITE_DIR}. Si no es así, borra ${pidFile}.`);
    }
  }

  fs.writeFileSync(pidFile, String(process.pid));
  const release = () => { try { fs.unlinkSync(pidFile); } catch {} };
  process.on("exit", release);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, shutdown);
  }
}

// Restauración síncrona: una segunda señal espera en la cola de eventos y no corta a medias.
function shutdown() {
  if (publishing) {
    try { fs.appendFileSync(HISTORY_FILE, JSON.stringify({ date: new Date().toISOString(), status: "publish_interrupted", id: publishing.id || null, startedAt: publishing.at }) + "\n", { mode: 0o600 }); } catch {}
  }
  const change = activeChange;
  if (!change) process.exit(0);

  try {
    // Sin backupPath el sitio aún no se tocó: basta con borrar las imágenes subidas.
    if (change.backupPath) restoreOriginalFiles(change.backupPath, change.originalFiles, change.siteDir);
    change.removeUploads();
    console.error("Cambio interrumpido por señal: sitio restaurado.");
    process.exit(0);
  } catch (error) {
    // Las imágenes se quedan: el sitio a medio restaurar puede seguir usándolas.
    console.error(`No se pudo restaurar el sitio al cerrar: ${error.message}. Revisa el respaldo en ${change.backupPath}`);
    process.exit(1);
  }
}

if (require.main === module) {
  // Con tickets el cliente aprueba en la vista previa; el modo directo cambiaría su sitio sin que lo vea.
  if (process.env.AGENT_NOTIFY_URL && process.env.AGENT_DIRECT_MODE === "1") {
    throw new Error("AGENT_DIRECT_MODE=1 no se puede usar con AGENT_NOTIFY_URL (tickets): cambiaría el sitio sin vista previa. Quita AGENT_DIRECT_MODE.");
  }
  // Los avisos llevan el enlace de revisión y van firmados: sin estas dos, el cliente no podría abrirlo o el receptor los rechazaría.
  if (process.env.AGENT_NOTIFY_URL && !PUBLIC_URL) {
    throw new Error("AGENT_NOTIFY_URL requiere AGENT_PUBLIC_URL: sin ella el enlace de revisión apunta a este equipo y no le abriría al cliente.");
  }
  if (process.env.AGENT_NOTIFY_URL && (process.env.AGENT_NOTIFY_SECRET || "").length < 16) {
    throw new Error("AGENT_NOTIFY_URL requiere AGENT_NOTIFY_SECRET de al menos 16 caracteres.");
  }
  // Mejor no arrancar que rechazar cada pedido con 409: AGENT_SITE_DIR debe ser la raíz de su propio clon git.
  if (process.env.AGENT_DIRECT_MODE !== "1" && !isGitRoot(SITE_DIR)) {
    throw new Error(`AGENT_SITE_DIR (${SITE_DIR}) no es la raíz de un repo git propio: clona o copia el sitio y haz git init (deploy/RUNBOOK.md, paso 7). Nunca apuntes al sitio vivo del hosting.`);
  }
  claimPidFile();

  try {
    updatePreviewLinks();
    const interrupted = failInterruptedChanges();
    if (interrupted.length) console.log(`Cambios interrumpidos marcados como fallidos: ${interrupted.join(", ")}`);
    const merged = recoverMergedApprovals();
    if (merged.length) console.log(`Cambios ya unidos a main que faltaba marcar como aprobados: ${merged.join(", ")}`);
    notifyInterruptedPublishes();
    const orphans = cleanOrphanPreviews();
    if (orphans.length) console.log(`Ramas huérfanas eliminadas: ${orphans.join(", ")}`);
  } catch (error) {
    // El servidor arranca igual; las rutas de cambios mostrarán el mismo error hasta que se arregle.
    console.error(`No se pudo limpiar vistas previas: ${error.message}`);
  }
  syncSite();

  // Las vistas previas caducan (PENDING_TTL_MS) aunque nadie pida otro cambio; si hay uno en curso, se espera al siguiente minuto.
  setInterval(() => withLock(cleanOrphanPreviews).catch(() => {}), 60 * 1000);

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Agente local V2 activo en http://127.0.0.1:${PORT}${PUBLIC_URL ? ` y ${PUBLIC_URL.origin}` : ""}`);
    console.log(`Modelo: ${MODEL}`);
    console.log(`Sitio: ${SITE_DIR}`);
  });
}

module.exports = {
  forClient,
  buildEditorPrompt,
  stripUnrequestedTitle,
  limitToNamedPages,
  handleChange,
  failInterruptedChanges,
  updatePreviewLinks,
  notifyInterruptedPublishes,
  collectSiteFiles,
  pruneBackups,
  claimPidFile,
  editOnlyIssues,
  rootToPrefix,
  selectContext,
  propagateShared,
  cleanOrphanPreviews,
  parseImage,
  parseImages,
  parseAttachments,
  completeTruncatedCss,
  validateChanges,
  fixUploadPaths,
  EDIT_ONLY_RULE,
  server
};
