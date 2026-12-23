// Limpieza y filtros de pedidos que llegan de tickets y correos reales (funciones puras). Ante la duda, el pedido pasa.

// Línea = palabra(s) del inicio + como mucho puntuación y hasta 3 palabras con mayúscula (un nombre).
const NAME_TAIL = /^[\s.,;:!¡¿?]*(\p{Lu}[\p{L}'.-]*(\s+\p{Lu}[\p{L}'.-]*){0,2})?[\s.,;:!?]*$/u;
const FAREWELL = /^(muchas gracias|gracias|un saludo|saludos|atentamente|cordialmente|atte\.?|enviado desde mi [^\s.,;:!]+)/i;
const GREETING = /^¡?(hola|buen[oa]s\s+(d[ií]as|tardes|noches)|estimad[oa]s?)/i;
const onlyWithName = (line, start) => {
  const match = start.exec(line.trim());
  return !!match && NAME_TAIL.test(line.trim().slice(match[0].length));
};

// ¿La línea de debajo de una despedida pide algo? Verbo solo al inicio: "Miami, FL, USA" o "Este mensaje incluye..." son firma.
// shortcut: lista corta de verbos y un aviso legal con "también" o que empiece por "elimine" se queda en el pedido; ampliar si un caso real se pierde.
const FOLLOW_UP = /(?<!\p{L})(?:tambien|ademas|necesito|necesitamos|quiero|queremos|quisiera)(?!\p{L})|^[\s¿¡*-]*(?:(?:y|e|por favor|porfa|luego)[\s,]+)*(?:us(?:a|e|en|ar)(?=\s+\p{L})|(?:(?:cambi|quit|agreg|agregu|reemplaz|reemplac|actualiz|actualic|elimin|borr|cre|insert|modific|modifiqu|arregl|coloc|coloqu)(?:a|e|en|ar)|pon|ponga|pongan|poner|anad(?:e|an|ir)|sub(?:e|an|ir)|inclu(?:ye|yan|ir)|corri(?:ge|jan)|corregir|sustitu(?:ye|yan|ir))(?:me|nos|se|les?|l[oa]s?)*(?!\p{L}))/iu;
const asksMore = line => !line.startsWith(">") && FOLLOW_UP.test(line.normalize("NFD").replace(/[\u0300-\u036f]/g, ""));

function cleanTicket(text) {
  const lines = String(text).split(/\r?\n/);
  let kept = lines, changed = false;

  const first = kept.findIndex(line => line.trim());
  const cut = kept.findIndex((line, i) => {
    const t = line.trim();
    return (t.length <= 200 && /^(El|On)\s.+\s(escribió|wrote):$/i.test(t))
      // Gmail parte en dos una línea de cita larga: "El …, Nombre (<correo>)" + "escribió:".
      || (/^(El|On)\s/.test(t) && /^(escribió|wrote):$/i.test((kept[i + 1] || "").trim()))
      || /^-{3,}\s*(Original Message|Mensaje original)\s*-{3,}$/i.test(t)
      || (/^(De|From):\s*\S/i.test(t) && /^(Enviado|Sent|Fecha|Date)(\s+el)?:/i.test((kept[i + 1] || "").trim()))
      || line === "--" || line === "-- ";
  });
  if (cut !== -1) { kept = kept.slice(0, cut); changed = true; }

  // Una despedida no corta si es el texto pedido ("pon en el pie:" + "Muchas gracias") o si más abajo sigue otro pedido.
  // Va después del corte del hilo y sin mirar citas: un verbo del correo anterior no cuenta.
  const lastText = kept.findLastIndex(line => line.trim());
  const farewell = kept.findIndex((line, i) => i > first && onlyWithName(line, FAREWELL)
    && !((kept[i - 1].trim() || i === lastText) && kept.slice(0, i).findLast(above => above.trim()).trim().endsWith(":"))
    && !kept.slice(i + 1).some(asksMore));
  if (farewell !== -1) { kept = kept.slice(0, farewell); changed = true; }

  // Tras el corte, solo el bloque citado del final es el hilo anterior; citas en medio ("cambia:\n> viejo\npor:\n> nuevo") son el pedido.
  const last = kept.findLastIndex(line => line.trim() && !line.startsWith(">"));
  const quotedAbove = kept.slice(0, last).some(line => line.startsWith(">"));
  // "… escribió:" que cutRe no reconoce (Yahoo "En …", "Soporte escribió:") es cabecera de hilo, no un pedido que termina en ":".
  const endsWithColon = kept[last]?.trim().endsWith(":") && !/(escribió|wrote):$/i.test(kept[last].trim());
  if (!quotedAbove && !endsWithColon) {
    const before = kept.length;
    kept = kept.filter((line, i) => i <= last || !line.startsWith(">"));
    changed ||= kept.length !== before;
  }

  const start = kept.findIndex(line => line.trim());
  if (start !== -1 && kept[start].trim().length <= 40 && onlyWithName(kept[start], GREETING)) {
    kept.splice(start, 1);
    changed = true;
  }

  const result = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return changed && result ? { text: result, cleaned: true } : { text, cleaned: false };
}

const EN = new Set(["the", "please", "on", "our", "with", "and", "to", "page", "website", "change", "add", "remove", "update", "replace", "instead", "of"]);
const ES = new Set(["el", "la", "los", "las", "de", "del", "en", "por", "que", "con", "y", "cambia", "pon", "quita", "página", "sitio",
  "agrega", "agregar", "añade", "cambiar", "poner", "reemplaza", "quitar", "botón", "sección", "portada", "título", "texto", "imagen", "color", "menú", "pie", "logo"]);
const ES_VERB = /^(cambiar?|pon|poner|agregar?|añade|quitar?|reemplaza|actualiza|elimina|borra|sube|usa)$/;

function isEnglish(text) {
  // Fuera lo citado y lo que va tras ":" (el texto en inglés que el cliente quiere poner); 'x' solo entre espacios, no "Ana's".
  const words = String(text).replace(/"[^"]*"|“[^”]*”|«[^»]*»|(^|\s)['‘][^'‘’\n]*['’](?=$|[\s\p{P}])|:.*/gmu, " ").toLowerCase().match(/\p{L}+/gu) || [];
  if (ES_VERB.test(String(text).toLowerCase().match(/\p{L}+/u)?.[0])) return false;
  const en = words.filter(word => EN.has(word)).length;
  const es = words.filter(word => ES.has(word)).length;
  return en >= 3 && en > 2 * es;
}

const VAGUE = /(^|[^\p{L}])(mejora|mejorar|m[aá]s bonit[ao]|m[aá]s profesional|m[aá]s atractiv[ao]|moderniza|redise[ñn]a|cambia el dise[ñn]o|actualiza el dise[ñn]o|que se vea mejor|arregla (la p[aá]gina|el sitio)|optimiza)(?![\p{L}])/iu;
// Cualquier dato concreto (texto citado, número, color, enlace, correo, "X por Y", "de X a Y") hace que el pedido pase.
const CONCRETE = /["“”«»'‘’]|\d|#[0-9a-f]{3,8}\b|https?:\/\/|www\.|\b[\w-]+\.(com|org|net|pe|es|mx|ar|co|cl|io)\b|\S@\S|\S\s+por\s+(?!favor(?![\p{L}]))\S|(^|\s)de\s+\S.*\s+a\s+\S|rgba?\(|(^|[^\p{L}])(roj[oa]s?|azul(es)?|verdes?|amarill[oa]s?|negr[oa]s?|blanc[oa]s?|gris(es)?|naranjas?|morad[oa]s?|rosas?|rosad[oa]s?|caf[eé]|marr[oó]n|violetas?|dorad[oa]s?|platead[oa]s?|celestes?|turquesas?|beige|lilas?|vino)(?![\p{L}])/iu;

// Nombrar algo del sitio, "algo: texto" o "que diga" ya dice qué cambiar.
const OBJECT = /\b(titulos?|subtitulos?|textos?|botone?s?|enlaces?|menus?|imagen(es)?|fotos?|fotografias?|logos?|logotipos?|banners?|seccion(es)?|parrafos?|colore?s?|fondos?|fuentes?|letras?|tamanos?|telefonos?|correos?|direccion(es)?|horarios?|precios?|formularios?|mapas?|videos?|galerias?|contrastes?|iconos?|red(es)? social(es)?|pie)\b|:\s*\S|\bque diga\b/;

// Todo el pedido es "cambiar algo genérico" sin decir cuál ni a qué ("Necesito cambiar una palabra", "cambia el color"):
// el modelo inventaba el cambio. Cualquier palabra de más (el botón, "a Hola", "por X") lo deja pasar.
const NO_TARGET = /^[¡¿]*(?:(?:hola|por favor|porfa|necesito|necesitamos|quiero|queremos|quisiera|me gustaria|nos gustaria|podrian|podrias|pueden|puedes|favor de)[\s,¡¿]+)*(?:cambia|cambiar|cambien|modifica|modificar|modifiquen|edita|editar|editen|actualiza|actualizar|actualicen|corrige|corregir|corrijan)\s+(?:(?:un|una|unos|unas|el|la|los|las|algun|alguna|algunos|algunas|otro|otra)\s+)?(?:palabras?|textos?|frases?|algo|cosas?|colore?s?|datos?|partes?|detalles?)(?:\s+(?:de|del|en)\s+(?:(?:la|el|mi|nuestra|nuestro)\s+)?(?:sitio|pagina|web|portada|inicio))?[\s,]*(?:por favor)?[\s.!?]*$/;

function vagueRequest(text, hasImages) {
  if (hasImages) return null;
  const plain = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const match = VAGUE.exec(text);
  // El verbo vago tiene que abrir el pedido (primeras 3 palabras): "cambia el logo, que se vea mejor" no es vago.
  if (!NO_TARGET.test(plain) && (!match || text.slice(0, match.index).trim().split(/\s+/).filter(Boolean).length >= 3 || CONCRETE.test(text) || OBJECT.test(plain))) return null;
  return {
    message: "Necesitamos más detalles: dinos qué texto, imagen, color o enlace cambiar y cómo debe quedar.",
    example: "cambia el título de la portada a \"Bienvenidos a Casa Ana\" o pon el teléfono 555-123-4567 en el pie de página."
  };
}

// Pedido mixto ("cambia X y agrega una sección"): la parte que crea algo nuevo se separa antes del modelo.
const REQUEST_VERB = "(?:cambia|cambiar|cambien|pon|poner|pongan|agrega|agregar|agreguen|añade|quita|quitar|reemplaza|actualiza|elimina|borra|sube|usa|crea|inserta|incluye|haz|modifica|corrige)(?![\\p{L}])";
// Cada grupo de espacios se mira una sola vez, desde su inicio: con más caminos, cientos de saltos seguidos tardaban segundos.
const CLAUSE_BREAK = new RegExp(`(?:(?<!\\s)\\s+y\\s+|[,;.]\\s+|(?<!\\s)(?=[^\\S\\n]*\\n)\\s+)(?=${REQUEST_VERB})`, "giu");
// Lo citado (cerrado o no) no se parte: "Agrega una sección y listo" entre comillas es el texto a poner.
const QUOTED = /"[^"]*(?:"|$)|“[^”]*(?:”|$)|«[^»]*(?:»|$)|(^|\s)['‘][^'‘’\n]*(?:['’](?=$|[\s\p{P}])|(?=\n|$))/gu;
// Galería, video, mapa o menú solo con "nuevo/a": "agrega un mapa de cómo llegar" puede ser editar el que ya hay.
const NEW_THING = /^(agrega|agregar|agreguen|anade|anadir|anadan|crea|crear|creen|inserta|insertar|inserten|incluye|incluir|incluyan|pon|poner|pongan)\s+((?:un|una|unos|unas|otra|otro)\s+)?(nuev[oa]s?\s+)?(?:(seccion(?:es)?|apartados?|paginas?|formularios?|testimonios?|blogs?|tiendas?|carritos?|chat|chatbot)|galerias?|videos?|mapas?|menus?)(\s+nuev[oa]s?)?(?!\p{L})/u;
const isNewThing = clause => {
  const match = NEW_THING.exec(clause.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase());
  if (!match) return false;
  const [, verb, article, newBefore, noun, newAfter] = match;
  // "pon testimonios en negrita" edita lo que hay: con pon/incluye el sustantivo solo cuenta con artículo o "nuevo/a".
  return !!(noun || newBefore || newAfter) && !!(article || newBefore || newAfter || !/^(?:pon|inclu)/.test(verb));
};
// Una parte sin verbo ("En la portada, ...") o que se refiere a lo separado ("cambia su fondo") pierde su contexto.
const HAS_VERB = new RegExp(`(?<!\\p{L})${REQUEST_VERB}`, "iu");
const REFERS_BACK = /(?<!\p{L})(?:su|sus|ahí|allí|ella|ellas)(?!\p{L})/iu;

function splitImpossible(text) {
  text = String(text);
  // Mismo largo que el original: los cortes se buscan en el texto sin citas y se aplican al original.
  const masked = text.replace(QUOTED, match => "x".repeat(match.length));
  const clauses = [];
  let from = 0;
  for (const match of masked.matchAll(CLAUSE_BREAK)) {
    clauses.push(text.slice(from, match.index).trim());
    from = match.index + match[0].length;
  }
  clauses.push(text.slice(from).trim());
  const impossible = clauses.filter(isNewThing);
  const possible = clauses.filter(clause => clause && !isNewThing(clause));
  if (possible.some(clause => !HAS_VERB.test(clause) || REFERS_BACK.test(clause))) return null;
  return impossible.length && possible.length ? { possible: possible.join(" y "), impossible } : null;
}

module.exports = { cleanTicket, isEnglish, vagueRequest, splitImpossible };
