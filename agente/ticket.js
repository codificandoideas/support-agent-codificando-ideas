// Limpieza y filtros de pedidos que llegan de tickets y correos reales (funciones puras). Ante la duda, el pedido pasa.

// Línea = palabra(s) del inicio + como mucho puntuación y hasta 3 palabras con mayúscula (un nombre).
const NAME_TAIL = /^[\s.,;:!¡¿?]*(\p{Lu}[\p{L}'.-]*(\s+\p{Lu}[\p{L}'.-]*){0,2})?[\s.,;:!?]*$/u;
const FAREWELL = /^(muchas gracias|gracias|un saludo|saludos|atentamente|cordialmente|atte\.?|enviado desde mi [^\s.,;:!]+)/i;
const GREETING = /^¡?(hola|buen[oa]s\s+(d[ií]as|tardes|noches)|estimad[oa]s?)/i;
const onlyWithName = (line, start) => {
  const match = start.exec(line.trim());
  return !!match && NAME_TAIL.test(line.trim().slice(match[0].length));
};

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
      || line === "--" || line === "-- "
      || (i > first && onlyWithName(line, FAREWELL));
  });
  if (cut !== -1) { kept = kept.slice(0, cut); changed = true; }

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

function vagueRequest(text, hasImages) {
  const match = VAGUE.exec(text);
  // El verbo vago tiene que abrir el pedido (primeras 3 palabras): "cambia el logo, que se vea mejor" no es vago.
  if (hasImages || !match || text.slice(0, match.index).trim().split(/\s+/).filter(Boolean).length >= 3 || CONCRETE.test(text)) return null;
  if (OBJECT.test(text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase())) return null;
  return {
    message: "Necesitamos más detalles: dinos qué texto, imagen, color o enlace cambiar y cómo debe quedar.",
    example: "cambia el título de la portada a \"Bienvenidos a Casa Ana\" o pon el teléfono 555-123-4567 en el pie de página."
  };
}

module.exports = { cleanTicket, isEnglish, vagueRequest };
