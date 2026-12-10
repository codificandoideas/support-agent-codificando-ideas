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
  let kept = lines.filter(line => !line.startsWith(">"));
  let changed = kept.length !== lines.length;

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

  const start = kept.findIndex(line => line.trim());
  if (start !== -1 && kept[start].trim().length <= 40 && onlyWithName(kept[start], GREETING)) {
    kept.splice(start, 1);
    changed = true;
  }

  const result = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return changed && result ? { text: result, cleaned: true } : { text, cleaned: false };
}

const EN = new Set(["the", "please", "on", "our", "with", "and", "to", "page", "website", "change", "add", "remove", "update", "replace", "instead", "of"]);
const ES = new Set(["el", "la", "los", "las", "de", "del", "en", "por", "que", "con", "y", "cambia", "pon", "quita", "página", "sitio"]);

function isEnglish(text) {
  const words = String(text).replace(/"[^"]*"|“[^”]*”|«[^»]*»/g, " ").toLowerCase().match(/\p{L}+/gu) || [];
  const en = words.filter(word => EN.has(word)).length;
  const es = words.filter(word => ES.has(word)).length;
  return en >= 3 && en > 2 * es;
}

const VAGUE = /(^|[^\p{L}])(mejora|mejorar|m[aá]s bonit[ao]|m[aá]s profesional|m[aá]s atractiv[ao]|moderniza|redise[ñn]a|cambia el dise[ñn]o|actualiza el dise[ñn]o|que se vea mejor|arregla (la p[aá]gina|el sitio)|optimiza)(?![\p{L}])/iu;
// Cualquier dato concreto (texto citado, número, color, enlace, correo, "X por Y", "de X a Y") hace que el pedido pase.
const CONCRETE = /["“”«»'‘’]|\d|#[0-9a-f]{3,8}\b|https?:\/\/|www\.|\b[\w-]+\.(com|org|net|pe|es|mx|ar|co|cl|io)\b|\S@\S|\S\s+por\s+\S|(^|\s)de\s+\S.*\s+a\s+\S|rgba?\(|(^|[^\p{L}])(roj[oa]s?|azul(es)?|verdes?|amarill[oa]s?|negr[oa]s?|blanc[oa]s?|gris(es)?|naranjas?|morad[oa]s?|rosas?|rosad[oa]s?|caf[eé]|marr[oó]n|violetas?|dorad[oa]s?|platead[oa]s?|celestes?|turquesas?|beige|lilas?|vino)(?![\p{L}])/iu;

function vagueRequest(text, hasImages) {
  if (hasImages || !VAGUE.test(text) || CONCRETE.test(text)) return null;
  return {
    message: "Necesitamos más detalles: dinos qué texto, imagen, color o enlace cambiar y cómo debe quedar.",
    example: "cambia el título de la portada a \"Bienvenidos a Casa Ana\" o pon el teléfono 555-123-4567 en el pie de página."
  };
}

module.exports = { cleanTicket, isEnglish, vagueRequest };
