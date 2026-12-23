const { SITE_ORIGIN } = require("./browser");
// Nuestros topes (total e inactividad) son los que mandan: el fetch de Node (undici) corta a los 300 s esperando
// cabeceras, y Ollama no las manda hasta el primer token (una página de 46 KB tarda ~5 min de prefill en CPU).
const ollamaAgent = new (require("undici").Agent)({ headersTimeout: 0, bodyTimeout: 0 });

const MODEL = process.env.OLLAMA_MODEL || "gemma4:e2b";
const OLLAMA_URL =
    process.env.OLLAMA_URL || "http://127.0.0.1:11434/api/chat";
// Sin num_ctx, Ollama recorta en silencio el prompt a su contexto por defecto.
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 32768;
// Tope de la respuesta: un bucle de generación termina en done_reason "length" (y se reintenta) antes de OLLAMA_TIMEOUT_MS.
// shortcut: 4096 tokens ≈ 4 min a ~17 tok/s en CPU; subirlo si un archivo editado no cabe en la respuesta.
const NUM_PREDICT = Number(process.env.OLLAMA_NUM_PREDICT) || 4096;
// Límite TOTAL de CADA intento a Ollama (fetch + lectura del stream; el reintento tiene el suyo): en CPU el primero puede gastar casi todo antes de "length".
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 5 * 60 * 1000;
// Además, tras el primer trozo, un silencio más largo que esto corta el intento (Ollama colgado a mitad de la generación).
// shortcut: tope fijo derivado de OLLAMA_TIMEOUT_MS, hacerlo variable propia si un modelo legítimo tarda más entre tokens.
const IDLE_MS = Math.min(120000, OLLAMA_TIMEOUT_MS / 3);
const TIMEOUT_MINUTES = OLLAMA_TIMEOUT_MS / 60000;
// Ollama lee un string como duración ("30m"); "-1" o segundos sin unidad van como número o responde 400.
const KEEP_ALIVE = /^-?\d+$/.test(process.env.OLLAMA_KEEP_ALIVE || "") ? Number(process.env.OLLAMA_KEEP_ALIVE) : process.env.OLLAMA_KEEP_ALIVE || "30m";
const SHARED_SECTIONS = ["header", "nav", "footer"];
// Tope único del mensaje al verificador (instrucción + contenido + inspección): num_ctx recorta en silencio lo que sobra
// y 60000 caracteres (~15-20k tokens) caben en NUM_CTX junto al system y NUM_PREDICT.
const MAX_INSPECTION_CHARS = 60000;
// performChange agrega esta pista a la instrucción; no es parte del pedido del cliente.
const IMAGE_HINT = "\n\nImagen nueva subida por el cliente";
const clientRequest = instruction => instruction.split(IMAGE_HINT)[0];
const normalize = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
// Palabras sin acentos, mayúsculas, comillas ni puntuación ("555-1234" y "$250" son una palabra).
const words = text => normalize(text).match(/[\p{L}\p{N}$@-]+/gu) || [];

// Lee el NDJSON de Ollama y devuelve lo mismo que sin stream: la última línea con el contenido de todas concatenado.
// Una línea {"error"} se devuelve tal cual; un stream que termina sin done:true es un error (nunca contenido parcial).
async function readOllamaStream(response, onChunk) {
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let valid;
    const parse = line => {
        const data = JSON.parse(line);
        if (data.error != null) return data;
        // Igual que sin stream: un message.content que falta o no es texto lo rechaza chatOllama, no se convierte a "".
        if (typeof data.message?.content === "string") {
            content += data.message.content;
            valid ??= true;
        } else if (data.message !== undefined) valid = false;
        if (data.done) return { ...data, message: valid ? { role: "assistant", content } : undefined };
    };
    for await (const chunk of response.body) {
        onChunk();
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines) {
            const data = line.trim() && parse(line);
            if (data) return data;
        }
    }
    buffer += decoder.decode();
    const data = buffer.trim() && parse(buffer);
    if (data) return data;
    throw new Error("La respuesta de Ollama terminó sin done:true (incompleta).");
}

// Señal del tope total del cambio en curso (la pone handleChange). Una sola por proceso: el candado permite un cambio a la vez.
const change = { signal: undefined };

// gemma con temperatura baja a veces entra en bucle: Ollama corta con 500 "repeat limit" (o una línea de error en el stream) o done_reason "length".
// Se reintenta una vez con algo más de variación; si vuelve a pasar, se avisa claro. Devuelve message.content.
// Si un intento pasa de OLLAMA_TIMEOUT_MS en total, o de IDLE_MS sin datos tras el primer trozo, lanza AbortError (quien llama pone el mensaje).
// shortcut: el mensaje de quien llama habla de minutos totales aunque el corte sea por inactividad; distinguirlos si confunde al diagnosticar.
async function chatOllama(messages) {
    let repeated = false;
    for (const options of [{ temperature: 0.1 }, { temperature: 0.3, repeat_penalty: 1.1 }]) {
        change.signal?.throwIfAborted();
        const retry = options.temperature === 0.1;
        const controller = new AbortController();
        // Un prompt grande necesita más prefill en CPU: ~15 ms por token (≈4 caracteres) que pase de ~5k tokens.
        const timeout = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS + Math.max(0, JSON.stringify(messages, (key, value) => key === "images" ? undefined : value).length - 20000) * 5);
        let idle;
        let finished = false;
        try {
            const response = await fetch(OLLAMA_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                // think: false: gemma4 "piensa" en inglés cientos de tokens antes del JSON (minutos en CPU) y no se usa.
                // keep_alive: Ollama descarga el modelo tras 5 min sin uso y el siguiente cambio paga ~11 s de carga. Es el mismo en
                // todas las llamadas (otro valor recarga). La RAM de la laptop es justa: se baja con OLLAMA_KEEP_ALIVE.
                // Con stream, la respuesta llega trozo a trozo y el tope de inactividad detecta un Ollama colgado a mitad de la generación.
                body: JSON.stringify({ model: MODEL, keep_alive: KEEP_ALIVE, stream: true, think: false, format: "json", options: { ...options, num_ctx: NUM_CTX, num_predict: NUM_PREDICT }, messages }),
                signal: change.signal ? AbortSignal.any([controller.signal, change.signal]) : controller.signal,
                dispatcher: ollamaAgent
            }).catch(error => {
                // Ollama apagado o inalcanzable: reintentar no sirve y el integrador necesita un código para reencolar.
                // shortcut: si cae a mitad de una reparación, performChange lo cuenta como intento fallido (no OLLAMA_DOWN); relanzarlo ahí si pasa seguido.
                if (["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH"].includes(error.cause?.code) || (error.message === "fetch failed" && error.name !== "AbortError")) {
                    throw Object.assign(new Error("El modelo no está disponible ahora; reintenta en unos minutos."), { code: "OLLAMA_DOWN" });
                }
                throw error;
            });

            if (!response.ok) {
                const detail = await response.text();
                // Repetición y respuesta cortada son el mismo bucle de gemma: terminan en el mismo error y quien llama decide cómo contarlo.
                if (response.status === 500 && /repeat limit/i.test(detail)) {
                    repeated = true;
                    if (retry) continue;
                    break;
                }
                throw new Error(`Ollama respondió ${response.status}: ${detail.slice(0, 500)}`);
            }

            // Los mocks de las pruebas responden JSON de una pieza (o sin headers): se leen como antes.
            const data = response.headers?.get?.("content-type")?.includes("ndjson")
                ? await readOllamaStream(response, () => {
                    clearTimeout(idle);
                    idle = setTimeout(() => controller.abort(), IDLE_MS);
                })
                : await response.json();
            // Con cabeceras ya enviadas, Ollama avisa del bucle con una línea de error y status 200: mismo trato que el 500.
            if (data.error != null) {
                if (/repeat limit/i.test(data.error)) {
                    repeated = true;
                    if (retry) continue;
                    break;
                }
                throw new Error(`Ollama respondió error: ${String(data.error).slice(0, 500)}`);
            }
            finished = true;
            if (data.done_reason === "length") {
                repeated = false;
                if (retry) continue;
                break;
            }
            if (typeof data.message?.content !== "string") {
                throw new Error("La respuesta de Ollama no contiene message.content.");
            }
            return data.message.content;
        } finally {
            clearTimeout(timeout);
            clearTimeout(idle);
            // Cuerpo sin leer hasta done:true (error, corte o excepción): se cierra la conexión antes del reintento o del throw.
            if (!finished) controller.abort();
        }
    }
    const loop = new Error("El modelo se cortó dos veces antes de terminar (se repetía o la respuesta no cabía). Prueba con una solicitud más corta o más concreta.");
    loop.code = "MODEL_LOOP";
    // El último corte fue por repetición, no por longitud: una página grande no explica el fallo.
    loop.repeated = repeated;
    throw loop;
}

// Nombre de página tal como lo escribe el cliente: "blog/Post.html" → "post". server.js lo usa para elegir páginas en sitios grandes.
const pageName = file => normalize(file.split("/").pop().replace(/\.html?$/i, ""));

const EVERYWHERE = /todas las p[aá]ginas|todo el sitio|cada p[aá]gina/i;
// Pedido explícito sobre una sola página: "en servicios.html", "solo en contacto", "la página de contacto".
// "solo" suelto no cuenta: "cambia solo el color del botón" sigue revisando y propagando header/nav/footer.
// Un archivo o página como destino de enlace ("lleva a contacto.html", "apunta a la página de contacto") tampoco.
function singlePageRequest(instruction, pages) {
    const request = normalize(clientRequest(instruction));
    if (EVERYWHERE.test(request)) return false;
    if (/(?:^|[\s(])en (?:la pagina |el archivo )?["']?\/?[\w./-]+\.html?\b/.test(request)) return true;
    const names = new Set(pages.map(pageName));
    if (names.has("index")) ["inicio", "principal", "home"].forEach(name => names.add(name));
    return [...request.matchAll(/(?<!(?:^|\s)(?:a la|hacia la|lleva a|apunta a|ir a) )pagina (?:de la |del |de )?([a-z0-9_-]+)/g), ...request.matchAll(/(?:solo|unicamente) (?:en|para) (?:la |el )?(?:[a-z]+ del? (?:la )?)?([a-z0-9_-]+)/g)]
        .some(match => names.has(match[1]));
}

const HOME = /^(?:portada|inicio|principal)$/;
// Páginas que nombra la solicitud, con las mismas reglas que singlePageRequest (que sigue igual: propagateShared depende de él).
// Para index solo "portada", "página de inicio" y "página principal": "principal" suelto es "título principal".
function namedPages(instruction, pages) {
    const request = normalize(clientRequest(instruction));
    if (EVERYWHERE.test(request)) return [];
    const htmlPages = pages.filter(file => /\.html?$/i.test(file));
    // "en contacto" / "en la contacto" solo cuenta si es exactamente una página existente que no es index ("en negrita" no);
    // no dentro de un texto citado ni en la locución "en contacto con".
    const others = new Set(htmlPages.map(pageName).filter(name => name !== "index"));
    const plain = request.replace(/["“”«»'][^"“”«»']*["“”«»']/g, " ");
    const names = new Set([
        ...[...plain.matchAll(/(?:^|[\s(])en (?:la |el )?([a-z0-9_-]+)(?![\w/-])(?! con\b)/g)].map(match => match[1]).filter(name => others.has(name)),
        ...[...request.matchAll(/(?<!(?:^|\s)(?:a la|hacia la|lleva a|apunta a|ir a) )pagina (?:de la |del |de )?([a-z0-9_-]+)/g), ...request.matchAll(/(?:solo|unicamente) (?:en|para) (?:la |el )?(?:[a-z]+ del? (?:la )?)?([a-z0-9_-]+)/g)].map(match => match[1])
    ]);
    // "en contacto.html y servicios.html" o "la página de contacto y la de servicios": solo la primera lleva "en" o "página".
    const listed = [...plain.matchAll(/(?:(?:^|[\s(])en|(?<!(?:^|\s)(?:a la|hacia la|lleva a|apunta a|ir a) )\bpagina) ((?:(?:la|el|de|del|pagina|archivo) )*[\w./-]+(?:(?:, | y | e )(?:(?:en|la|el|de|del|pagina|archivo) )*[\w./-]+)+)(?![\w@./-])/g)].flatMap(match => {
        // "En la portada, servicios debe ir en negrita": una coma sola no hace lista.
        if (!/ (?:y|e) |\.html?\b.*, .*\.html?\b/.test(match[1])) return [];
        const items = match[1].split(/, | y | e /).map(item => item.split(" ").pop().replace(/^\/|\.+$/g, ""));
        const stop = items.findIndex(item => !/\.html?$/.test(item) && !others.has(item) && !HOME.test(item));
        return stop === -1 ? items : items.slice(0, stop);
    });
    listed.filter(item => others.has(item)).forEach(item => names.add(item));
    // "en blog/index.html" es esa ruta; "en index.html" es la de la raíz si existe, y si no cualquier index.html.
    const paths = [...request.matchAll(/(?:^|[\s(])en (?:la pagina |el archivo )?["']?\/?([\w./-]+\.html?)\b/g)].map(match => match[1]).concat(listed.filter(item => /\.html?$/.test(item)));
    const byPath = file => paths.some(name => file.toLowerCase() === name || (!name.includes("/") && !htmlPages.some(page => page.toLowerCase() === name) && pageName(file) === pageName(name)));
    const index = (listed.length > 1 && listed.some(item => HOME.test(item))) || /(?<!(?:^|\s)(?:a la|hacia la|lleva a|apunta a|ir a) )(?:portada|pagina (?:de inicio|principal))\b/.test(request);
    return htmlPages.filter(file => byPath(file) || names.has(pageName(file)) || (index && /^index\.html?$/i.test(file)));
}

// Mete elementos mientras quepan en el tope; el resto solo se nombra.
function fitList(items, budget) {
    const kept = [];
    let size = 0;
    for (const item of items) {
        const length = JSON.stringify(item).length;
        if (size + length > budget) break;
        kept.push(item);
        size += length;
    }
    return kept;
}

// Recorta una página para que su JSON quepa en chars: listas cada vez más cortas y bodyText con lo que sobre.
function shrink(page, chars) {
    if (!page?.snapshot) return page;
    for (let n = 50; n > 0; n = Math.floor(n / 2)) {
        // Los textos sueltos de las listas (errores de consola, jsonLd) también se acortan: uno enorme no debe dejar solo el título.
        const cut = value => Array.isArray(value) ? value.slice(0, n).map(item => typeof item === "string" ? item.slice(0, 500) : item) : value;
        const snapshot = Object.fromEntries(Object.entries(page.snapshot).map(([key, value]) => [key, key === "bodyText" ? "" : cut(value)]));
        const small = { ...page, browserErrors: cut(page.browserErrors), failedRequests: cut(page.failedRequests), snapshot };
        let over = JSON.stringify(small).length - chars;
        if (over > 0) continue;
        snapshot.bodyText = String(page.snapshot.bodyText || "").slice(0, -over);
        // Comillas y saltos de línea ocupan 2 caracteres en el JSON: se recorta hasta que quepa.
        while ((over = JSON.stringify(small).length - chars) > 0) snapshot.bodyText = snapshot.bodyText.slice(0, -over);
        return small;
    }
    return { snapshot: { title: page.snapshot.title } };
}

// Lo propio del sitio que no carga; lo externo (CDN, fuentes, analytics) falla con la red y no es del sitio.
// shortcut: un absoluto al dominio publicado (canonical) cuenta como externo; pasar ese host desde browser.js si da falsos aprobados.
const ownFailure = request => request.error !== "Enlace a una página que no existe" && String(request.url || "").startsWith(SITE_ORIGIN + "/");

// Inspecciones de una sola página (sin "pages") se tratan como index.html.
const pagesOf = inspection => inspection.pages || {
    "index.html": {
        snapshot: inspection.snapshot,
        browserErrors: inspection.browserErrors || [],
        failedRequests: inspection.failedRequests || []
    }
};

const sectionText = (page, tag) => page?.shared?.[tag] ?? page?.snapshot?.sections?.find(section => section.tag === tag)?.text;

// header/nav/footer que antes eran iguales en varias páginas y ahora ya no: el cambio quedó a medias.
function sharedSectionIssues(instruction, before, after) {
    // Un pedido explícito sobre una página puede romper la igualdad a propósito.
    if (singlePageRequest(instruction, Object.keys(before))) return [];
    const issues = [];
    for (const tag of SHARED_SECTIONS) {
        const groups = new Map();
        for (const file of Object.keys(before)) {
            const text = sectionText(before[file], tag);
            if (text && after[file]) groups.set(text, [...(groups.get(text) || []), file]);
        }
        for (const files of groups.values()) {
            const changed = files.filter(file => sectionText(after[file], tag) !== sectionText(before[file], tag));
            const same = files.filter(file => !changed.includes(file));
            if (changed.length && same.length) {
                issues.push(`El <${tag}> cambió en ${changed.join(", ")} pero sigue igual en ${same.join(", ")}; aplícalo en todas las páginas.`);
            }
        }
    }
    return issues;
}

// Estados de una <img> del snapshot (inspecciones viejas sin estos campos no cuentan como mal).
const isBroken = image => image?.src != null && image.visible === true && image.complete === true && image.naturalWidth === 0;
// fill (por defecto) estira; cover/contain/none/scale-down conservan la proporción. Un SVG en <img> nunca se estira (preserveAspectRatio).
const isDistorted = image => !/\.svg(?:[?#]|$)/i.test(image?.current || image?.src || "") && image?.width > 0 && image.height > 0 && image.naturalWidth > 0 && image.naturalHeight > 0 &&
    (image.objectFit ?? "fill") === "fill" &&
    Math.abs((image.width / image.height) / (image.naturalWidth / image.naturalHeight) - 1) > 0.15;
const isShown = image => image?.visible === true && image.width > 0 && image.height > 0;

// Imágenes rotas, deformadas u ocultas por el cambio; las que ya estaban así antes no bloquean.
// La misma imagen es la de la misma página y posición entre las <img> (un reemplazo cambia el src, no el lugar).
// shortcut: agregar o quitar una <img> corre las posiciones; por eso también cuenta como "ya estaba mal" otra <img> previa
// con el mismo src en la página. Si da falsos rechazos al reordenar, emparejar por selector o alt.
function imageIssues(before, after) {
    const issues = [];
    for (const [file, page] of Object.entries(after)) {
        const previous = before[file]?.snapshot?.images || [];
        (page.snapshot?.images || []).forEach((image, i) => {
            const wasBad = check => check(previous[i]) || previous.some(old => old?.src === image?.src && check(old));
            const src = image?.current || image?.src;
            if (isBroken(image) && !wasBad(isBroken)) {
                issues.push(`Imagen rota en ${file}: ${src} no carga. Revisa la ruta (es relativa al archivo que la usa).`);
            } else if (isDistorted(image) && !wasBad(isDistorted)) {
                issues.push(`Imagen deformada en ${file}: ${src} se muestra a ${image.width}x${image.height} pero es de ${image.naturalWidth}x${image.naturalHeight}; respeta su proporción (quita width o height, o usa object-fit: cover).`);
            // Oculta solo si esa misma src se veía antes (una <img> nueva en un menú oculto no es "ocultar") y no sigue cargando.
            } else if (!isShown(image) && !(image?.visible && image.complete === false) &&
                previous.some(old => old?.src === image?.src && isShown(old)) && !previous.some(old => old?.src === image?.src && !isShown(old))) {
                issues.push(`Imagen oculta en ${file}: ${src} se veía y ahora mide 0 o no es visible.`);
            }
        });
    }
    return issues;
}

// Márgenes y tamaños: la página que no tenía scroll horizontal y ahora sí quedó rota (en ese ancho).
function overflowIssues(before, after) {
    return Object.entries(after).flatMap(([file, page]) => [["desktop", "computadora"], ["mobile", "celular"]]
        .filter(([key]) => page.snapshot?.overflow?.[key] && before[file]?.snapshot?.overflow?.[key] === false)
        .map(([, label]) => `En ${file} la página ahora se desborda a lo ancho en ${label} (aparece scroll horizontal): un margen, padding o ancho quedó demasiado grande; usa una medida menor, % o max-width.`));
}

// "cambia X por Y": gemma (editor, revisor y verificador) a veces lee "el título Contacto por Hablemos" como poner el texto
// "Contacto por Hablemos" y lo aprueba. Es ese error si la frase aparece nueva, X ya estaba y no se reemplazó en ningún lado,
// e Y no estaba: así un texto nuevo que lleva "por" ("lunes a viernes por la mañana") no se toma como reemplazo.
// Por palabras, sin puntuación ni comillas: "¿... Contacto por Hablemos?" y "\"Contacto\" por \"Hablemos\"" cuentan igual.
function replacementIssues(instruction, before, after) {
    const siteWords = pages => words(Object.values(pages).map(page => `${page?.snapshot?.title || ""} ${page?.snapshot?.bodyText || ""}`).join(" "));
    const previous = siteWords(before), current = siteWords(after);
    const count = (list, word) => list.filter(item => item === word).length;
    const has = (list, phrase) => ` ${list.join(" ")} `.includes(` ${phrase} `);
    const request = words(clientRequest(instruction));
    return request.flatMap((word, i) => word === "por" && i > 0 && i < request.length - 1 ? [[request[i - 1], request[i + 1]]] : [])
        .filter(([old, replacement]) => has(current, `${old} por ${replacement}`) && !has(previous, `${old} por ${replacement}`) &&
            count(previous, old) > 0 && count(current, old) >= count(previous, old) && !count(previous, replacement))
        .map(([old, replacement]) => `Se puso el texto "${old} por ${replacement}" tal cual y "${old}" sigue igual: la solicitud pide reemplazar "${old}" por "${replacement}".`);
}

// "X por Y" aplicado en otro texto ("Blog por Noticias" puso Noticias en el <h1> y dejó el menú) o, con "en todas las
// páginas", a medias. X e Y son frases: lo citado entre comillas o las palabras seguidas con mayúscula o dígito junto a "por"
// (la primera palabra de la solicitud no cuenta: "Cambia"). Solo pares con X visible antes e Y nuevo en el sitio; X en
// minúscula no forma par: "cambia el teléfono por 555-9876" no exige quitar la etiqueta "Tel:".
// Una línea cuyo texto nuevo está tal cual en la solicitud la pidió otra parte ("y el título por \"Últimas noticias\"").
// shortcut: no revisa páginas que ganaron o perdieron líneas, textos fuera de bodyText (<title>, alt, placeholder), X en
// minúscula ni "a"/"con" en vez de "por"; comparar por elemento si gemma falla ahí.
function unrequestedTextIssues(instruction, before, after) {
    const request = clientRequest(instruction);
    const phrase = text => ` ${words(text).join(" ")} `;
    const count = (text, target) => phrase(text).split(` ${target} `).length - 1;
    const siteBefore = Object.values(before).map(page => `${page?.snapshot?.title || ""}\n${page?.snapshot?.bodyText || ""}`).join("\n");
    const visibleBefore = Object.values(before).map(page => page?.snapshot?.bodyText || "").join("\n");
    const tokens = request.split(/\s+/).filter(Boolean);
    const quote = /["“”«»]/;
    // Desde el "por" hacia un lado (step -1 o 1): la cita completa (hasta que las comillas cierren) o la racha de palabras
    // con mayúscula/dígito, sin cruzar un signo de fin de frase.
    const side = (i, step) => {
        const taken = [];
        const inside = j => j > 0 && j < tokens.length;
        if (inside(i + step) && quote.test(tokens[i + step])) {
            for (let j = i + step; inside(j); j += step) {
                taken.push(tokens[j]);
                if ((taken.join(" ").match(/["“”«»]/g) || []).length % 2 === 0) break;
            }
        } else {
            for (let j = i + step; inside(j) && /^[(¿¡]*(?:\p{Lu}|\d)/u.test(tokens[j]); j += step) {
                taken.push(tokens[j]);
                if (/[.,;:!?)]$/.test(tokens[step > 0 ? j : j - 1])) break;
            }
        }
        return words((step > 0 ? taken : taken.reverse()).join(" ")).join(" ");
    };
    const pairs = tokens.flatMap((token, i) => {
        if (words(token).join() !== "por") return [];
        const old = side(i, -1), replacement = side(i, 1);
        return old && replacement && count(visibleBefore, old) && !count(siteBefore, replacement) ? [[old, replacement]] : [];
    });
    const requested = phrase(request);
    const issues = [];
    for (const [old, replacement] of pairs) {
        for (const [file, page] of Object.entries(after)) {
            if (!before[file]?.snapshot || !page?.snapshot) continue;
            const previous = String(before[file].snapshot.bodyText || "").split("\n"), current = String(page.snapshot.bodyText || "").split("\n");
            if (previous.length === current.length) {
                current.forEach((line, i) => {
                    // Y apareció en una línea donde X no bajó (otro texto u otro enlace del mismo menú) y no la pidió otra parte.
                    if (line !== previous[i] && count(line, replacement) > count(previous[i], replacement) &&
                        count(line, old) >= count(previous[i], old) && (phrase(line) === ` ${replacement} ` || !requested.includes(phrase(line)))) {
                        issues.push(`En ${file} se cambió "${previous[i].trim()}" por "${line.trim()}", que no se pidió: solo reemplaza "${old}" por "${replacement}" y deja lo demás igual.`);
                    }
                });
            }
            const was = count(previous.join("\n"), old);
            if (EVERYWHERE.test(request) && was && count(current.join("\n"), old) >= was) {
                issues.push(`En ${file} sigue "${old}": la solicitud pide cambiarlo por "${replacement}" en todas las páginas.`);
            }
        }
    }
    return issues;
}

// Teléfonos (8+ dígitos con espacios o guiones) y montos con $ o € nuevos en el texto visible que no salen de la solicitud
// ni del contenido del cliente: gemma los inventa y la vista previa no avisa.
// shortcut: compara contra todo el sitio ANTES, no por página; un monto movido de una página a otra no se marca.
// extra: { before, after } texto que el navegador no da (meta description y og:description, páginas que no cargaron ANTES).
function inventedDataIssues(instruction, before, after, clientContent = "", extra = {}) {
    const visible = pages => Object.values(pages).map(page => `${page?.snapshot?.title || ""}\n${page?.snapshot?.bodyText || ""}`).join("\n");
    const allowed = `${clientRequest(instruction)}\n${clientContent}`;
    // Fechas y temporadas ("12-03-2025", "2025-03-15", "2025 - 2026") no son teléfonos.
    const DATE = /^(?:\d{1,2}\s*[-/.]\s*\d{1,2}\s*[-/.]\s*\d{2,4}|\d{4}\s*-\s*\d{1,2}\s*-\s*\d{1,2}|(?:19|20)\d{2}\s*-\s*(?:19|20)\d{2})$/;
    const phones = text => (text.match(/\d(?:[ -]*\d){7,}/g) || []).filter(raw => !DATE.test(raw.trim())).map(raw => [raw, raw.replace(/\D/g, "")]);
    // En lo permitido también "(55) 1234.5678" o "55 1234 - 5678"; cada número por separado.
    const numbers = text => (text.match(/\d(?:[\s().-]{0,3}\d)*/g) || []).map(run => run.replace(/\D/g, ""));
    // Con Q (quetzales) y MXN/USD/GTQ también.
    // "Q3" o "Q5 Ultra" no son quetzales: tras Q, 2+ dígitos o decimales.
    // Código delante o detrás, en mayúsculas o no ("USD 150", "150 usd").
    // Solo los códigos ignoran mayúsculas: "q12" en minúscula no son quetzales.
    const CODE = String.raw`(?:[Mm][Xx][Nn]|[Uu][Ss][Dd]|[Gg][Tt][Qq])`;
    // "USD 150 mil" se lee como amountsIn (150000): si no, el mismo monto de antes sale como inventado.
    const money = text => (text.replace(/(\d+)\s*mil\b/gi, "$1000").match(new RegExp(String.raw`(?:[$€]|\bQ\.?(?=\s?(?:\d{2}|\d[.,]\d))|\b${CODE})\s?(?:${NUMBER})|(?:${NUMBER})(?:\s?€|\s?${CODE}\b)`, "g")) || []).map(raw => [raw.trim(), amount(raw)]);
    const textBefore = `${visible(before)}\n${extra.before || ""}`, textAfter = `${visible(after)}\n${extra.after || ""}`;
    const knownNumbers = [...numbers(textBefore), ...numbers(allowed)];
    // Cualquier número de antes o de lo permitido ("500 MXN" → "$500 MXN"; "15 mil" → $15,000).
    const knownAmounts = new Set([...amountsIn(textBefore), ...amountsIn(allowed)]);
    const issues = [];
    // Igual que sameNumber de server.js: los últimos min(10, ambos largos) dígitos; con 7, el número completo.
    const sameNumber = (digits, run) => {
        const k = Math.min(10, digits.length, run.length);
        return k >= 8 ? run.includes(digits.slice(-k)) : k >= 7 && digits === run;
    };
    for (const [raw, digits] of phones(textAfter)) {
        if (!knownNumbers.some(run => sameNumber(digits, run))) issues.push(`Apareció el teléfono "${raw}", que no estaba en el sitio ni en la solicitud ni en el contenido del cliente: no inventes teléfonos.`);
    }
    for (const [raw, value] of money(textAfter)) {
        if (!knownAmounts.has(value)) issues.push(`Apareció el monto "${raw}", que no estaba en el sitio ni en la solicitud ni en el contenido del cliente: no inventes precios.`);
    }
    return [...new Set(issues)];
}

// "$1,200.00", "1 200 €" y "1200" son el mismo monto, y "99.90" y 99.9 también: como número. Un separador seguido de
// 1 o 2 dígitos al final es decimal; los demás, de miles.
const amount = raw => {
    // "Q.50" son 50 quetzales, no 0.50: el punto del prefijo no es decimal.
    const digits = raw.trim().replace(/^Q\.?\s*/i, "").replace(/[^\d.,]/g, "").replace(/[.,]+$/, "");
    const cents = /[.,](\d{1,2})$/.exec(digits);
    return String(Number(`${(cents ? digits.slice(0, cents.index) : digits).replace(/\D/g, "")}.${cents?.[1] || 0}`));
};
const NUMBER = String.raw`\d{1,3}(?:[ .,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?`;
// Todos los montos de un texto, normalizados ("15 mil" → 15000).
const amountsIn = text => (String(text).replace(/(\d+)\s*mil\b/gi, "$1000").match(new RegExp(NUMBER, "g")) || []).map(amount);

// edited: [{ file, antes, despues }] con el código que cambió en cada archivo; solo se usa si la inspección no notó nada.
async function verifyChange(instruction, beforeInspection, afterInspection, clientContent = "", extraText = {}, edited = []) {
    if (!beforeInspection?.snapshot || !afterInspection?.snapshot) {
        throw new Error("Faltan datos de inspección para verificar el cambio.");
    }

    // Al modelo pequeño solo le llegan completas las páginas que cambiaron; de las demás, un resumen.
    const before = pagesOf(beforeInspection);
    const after = pagesOf(afterInspection);
    const changedPages = Object.keys(after).filter(file =>
        JSON.stringify(before[file]?.snapshot) !== JSON.stringify(after[file].snapshot));
    // Un cambio que la inspección no mide (el fondo de un <p>): se muestran las páginas editadas o las que nombra el pedido;
    // con la primera, gemma lo rechazaba por ser otra página.
    const own = edited.map(({ file }) => file).filter(file => after[file]);
    const related = own.length ? own : namedPages(instruction, Object.keys(after));
    const detailed = changedPages.length ? changedPages : related.length ? related : Object.keys(after).slice(0, 1);
    const editedText = changedPages.length || !edited.length ? ""
        : `CÓDIGO QUE CAMBIÓ EN LOS ARCHIVOS (comprobado; la inspección no mide esta propiedad, verifica con él):\n${JSON.stringify(edited).slice(0, 4000)}\n\n`;
    const unchanged = Object.keys(after).filter(file => !detailed.includes(file)).map(file => ({
        file,
        sinCambios: true,
        browserErrors: after[file].browserErrors,
        failedRequests: after[file].failedRequests
    }));
    const forModel = page => {
        const { shared, ...rest } = page || {};
        // Los campos de medida de <img> son para imageIssues; al modelo solo le van alt/src/current/visible.
        if (rest.snapshot?.images) rest.snapshot = { ...rest.snapshot, images: rest.snapshot.images.map(({ alt, src, current, visible }) => ({ alt, src, current, visible })) };
        return rest;
    };
    const summary = page => page?.snapshot
        ? { title: page.snapshot.title, headings: page.snapshot.headings, sections: (page.snapshot.sections || []).map(({ tag, text }) => ({ tag, text })), browserErrors: page.browserErrors }
        : page;
    // Todo va bajo un solo tope, por prioridad: cambiadas completas (ANTES y DESPUÉS) -> cambiadas resumidas -> otras páginas.
    // Las que no caben solo se nombran (ya van en PÁGINAS MODIFICADAS); si ni la primera cabe completa, va recortada.
    // La lista de PÁGINAS MODIFICADAS (con tope) y la segunda clave de cada página (va en ANTES y en DESPUÉS) también cuentan.
    const listed = fitList(changedPages, MAX_INSPECTION_CHARS / 12);
    const modifiedList = listed.join(", ") + (listed.length < changedPages.length ? ` y ${changedPages.length - listed.length} más` : "");
    let budget = MAX_INSPECTION_CHARS - instruction.length - clientContent.length - modifiedList.length - editedText.length -
        detailed.reduce((total, file) => total + file.length + 4, 0);
    const pairs = detailed.map(file => [file, forModel(before[file]), forModel(after[file])]);
    const full = fitList(pairs, budget);
    if (!full.length) full.push([detailed[0], ...pairs[0].slice(1).map(page => shrink(page, (budget - detailed[0].length) / 2 - 10))]);
    budget -= JSON.stringify(full).length;
    const summarized = fitList(pairs.slice(full.length).map(([file, ...pages]) => [file, ...pages.map(summary)]), budget);
    budget -= JSON.stringify(summarized).length;
    const shown = [...full, ...summarized];
    const pick = side => Object.fromEntries(shown.map(([file, ...pages]) => [file, pages[side]]));

    // Regla determinista: se calcula antes del modelo y se aplica diga lo que diga.
    const brokenImages = [...imageIssues(before, after), ...overflowIssues(before, after),
        ...Object.keys(after).filter(file => before[file]?.snapshot && !after[file].snapshot)
            .map(file => `${file} dejó de cargar tras el cambio.`)];

    try {
        const content = await chatOllama([
            {
                role: "system",
                content: `Eres un verificador independiente de modificaciones web.

Tu trabajo es comprobar si el sitio realmente refleja la solicitud del usuario.

REGLAS:
- Compara la solicitud con la inspección ANTES y DESPUÉS.
- Usa principalmente el DOM, los textos visibles y los estilos recopilados.
- Comprueba todas las partes de la solicitud.
- No apruebes un cambio solamente porque el texto aparezca en la explicación.
- Comprueba que se modificó el elemento correcto.
- Detecta contenido anterior que haya desaparecido sin justificación.
- Distingue los errores que ya existían antes de la modificación de los errores nuevos.
- Si la inspección posterior falló, no apruebes.
- Si faltan datos para comprobar una parte importante, indícalo como problema.
- No inventes resultados visuales que no puedas observar.
- Los colores de la inspección vienen en #rrggbb (o rgba() si son transparentes): #0055CC y rgb(0, 85, 204) son el mismo color.
- Los tamaños (fontSize, margin, padding, width) vienen ya calculados en px: 2rem es 32px; "más grande" o "más espacio" se comprueba comparando ANTES y DESPUÉS.
- Una captura de pantalla no demuestra por sí sola que todos los detalles visuales sean correctos.

Devuelve exclusivamente JSON con esta estructura:

{
  "approved": true,
  "issues": [],
  "review": "Explicación breve en español",
  "verifiedTasks": [],
  "unverifiedTasks": []
}

Usa approved=false si existe algún problema importante o si no se cumplió la solicitud.`
            },
            {
                role: "user",
                content:
                    `SOLICITUD ORIGINAL:\n${instruction}\n\n` +
                    (clientContent && `${clientContent}Marca como problema cualquier texto nuevo que contradiga el CONTENIDO OFICIAL DEL CLIENTE.\n\n`) +
                    // Solo se verifica tras aplicar cambios: si el DOM medido no cambió, el cambio está en algo que la inspección no mide.
                    `PÁGINAS MODIFICADAS: ${modifiedList || "ninguna visible en la inspección (los archivos sí cambiaron; no lo cuentes como problema solo por eso)"}\n\n` +
                    editedText +
                    `INSPECCIÓN ANTES:\n${JSON.stringify(pick(0))}\n\n` +
                    `INSPECCIÓN DESPUÉS:\n${JSON.stringify(pick(1))}` +
                    (unchanged.length ? `\n\nOTRAS PÁGINAS:\n${JSON.stringify(fitList(unchanged, budget))}` : "")
            }
        ]);

        let result;

        try {
            result = JSON.parse(content);
        } catch {
            throw new Error("El verificador devolvió JSON inválido.");
        }

        if (
            typeof result.approved !== "boolean" ||
            !Array.isArray(result.issues) ||
            typeof result.review !== "string"
        ) {
            throw new Error("La respuesta del verificador tiene una estructura inválida.");
        }

        // Una imagen o archivo que antes cargaba y ahora no (ruta mal escrita) no se aprueba, diga lo que diga el modelo.
        // Por página: un fallo que ya existía en otra página no tapa uno nuevo.
        const failedBefore = new Set((beforeInspection.failedRequests || []).map(request => `${request.page}|${request.url}`));
        for (const request of afterInspection.failedRequests || []) {
            const ownSite = request.error === "Enlace a una página que no existe" || ownFailure(request);
            if (!ownSite) console.warn(`Recurso externo que no cargó (no bloquea): ${request.url}`);
            else if (!failedBefore.has(`${request.page}|${request.url}`)) {
                result.approved = false;
                result.issues.push(request.error === "Enlace a una página que no existe"
                    ? `Enlace roto en ${request.page}: ${request.url} no es una página del sitio. Las rutas son relativas al archivo que las usa.`
                    : `No carga en el navegador: ${request.url}. Revisa la ruta (es relativa al archivo que la usa).`);
            }
        }

        if (brokenImages.length) {
            result.approved = false;
            result.issues.push(...brokenImages);
        }

        const sharedIssues = [...sharedSectionIssues(instruction, before, after), ...replacementIssues(instruction, before, after),
            ...unrequestedTextIssues(instruction, before, after), ...inventedDataIssues(instruction, before, after, clientContent, extraText)];
        if (sharedIssues.length) {
            result.approved = false;
            result.issues.push(...sharedIssues);
        }

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`La verificación superó el límite de tiempo (más de ${TIMEOUT_MINUTES} minutos).`);
        }

        throw error;
    }
}


async function verifyCurrentState(instruction, inspection, clientContent = "") {
    if (!inspection?.snapshot) {
        throw new Error("No hay una inspección válida del sitio actual.");
    }

    // Las páginas que nombra la solicitud (o index.html) van completas; las demás, resumidas.
    const pages = pagesOf(inspection);
    const named = Object.keys(pages).filter(file => clientRequest(instruction).toLowerCase().includes(file.toLowerCase()));
    const relevant = named.length ? named : Object.keys(pages).slice(0, 1);
    // Un solo tope para todo el mensaje (ver MAX_INSPECTION_CHARS): relevantes completas -> las demás resumidas mientras quepan.
    let budget = MAX_INSPECTION_CHARS - instruction.length - clientContent.length;
    const entries = Object.entries(pages).map(([file, { shared, ...page }]) => [file, relevant.includes(file) || !page.snapshot
        ? page
        : { title: page.snapshot.title, headings: page.snapshot.headings, bodyText: page.snapshot.bodyText.slice(0, 1500) }]);
    const relevantEntries = entries.filter(([file]) => relevant.includes(file));
    let shownRelevant = fitList(relevantEntries, budget);
    // Si no caben todas completas, cada relevante va recortada a su parte del tope.
    if (shownRelevant.length < relevantEntries.length) shownRelevant = relevantEntries.map(([file, page]) => [file, shrink(page, budget / relevantEntries.length - file.length - 10)]);
    budget -= JSON.stringify(shownRelevant).length;
    const state = Object.fromEntries([
        ...shownRelevant,
        ...fitList(entries.filter(([file]) => !relevant.includes(file)), budget)
    ]);

    try {
        const content = await chatOllama([
            {
                role: "system",
                content: `Eres un verificador de solicitudes de mantenimiento web.

Debes comprobar si el estado ACTUAL del sitio ya cumple completamente la solicitud del usuario.

REGLAS:
- Evalúa el DOM, textos visibles y estilos recopilados.
- Los colores vienen en #rrggbb (o rgba() si son transparentes): #0055CC y rgb(0, 85, 204) son el mismo color.
- No necesitas que exista una modificación reciente.
- Si el resultado solicitado ya existe y está correctamente aplicado, aprueba.
- Si falta algún requisito importante, rechaza.
- No confundas una explicación con una modificación real.
- Si la inspección falló o la parte del sitio que pide la solicitud da error en el navegador, no apruebes.
- No inventes información.

Devuelve exclusivamente JSON:

{
  "approved": true,
  "issues": [],
  "review": "Explicación breve en español",
  "verifiedTasks": [],
  "unverifiedTasks": []
}`
            },
            {
                role: "user",
                content:
                    `SOLICITUD:\n${instruction}\n\n` +
                    (clientContent && `${clientContent}Si un dato que la solicitud involucra contradice el CONTENIDO OFICIAL DEL CLIENTE, no apruebes.\n\n`) +
                    `ESTADO ACTUAL DEL SITIO:\n${JSON.stringify(state)}`
            }
        ]);

        let result;

        try {
            result = JSON.parse(content);
        } catch {
            throw new Error("El verificador devolvió JSON inválido.");
        }

        if (
            typeof result.approved !== "boolean" ||
            !Array.isArray(result.issues) ||
            typeof result.review !== "string"
        ) {
            throw new Error("La respuesta del verificador es inválida.");
        }

        // Mismo criterio que verifyChange: bloquea la inspección fallida (o una página de la solicitud que no cargó) y un recurso
        // propio que no carga; un enlace roto que ya existía es contenido del sitio. Lo externo y la consola solo los ve el modelo.
        const failed = relevant.flatMap(file => pages[file].failedRequests || []);
        failed.filter(request => request.error !== "Enlace a una página que no existe" && !ownFailure(request))
            .forEach(request => console.warn(`Recurso externo que no cargó (no bloquea): ${request.url}`));
        if (inspection.success !== true || relevant.some(file => !pages[file].snapshot)) {
            result.approved = false;
            result.issues.push("La inspección del sitio falló.");
        }
        for (const request of failed.filter(ownFailure)) {
            result.approved = false;
            result.issues.push(`No carga en el navegador: ${request.url}. Revisa la ruta (es relativa al archivo que la usa).`);
        }

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`La verificación superó el límite de tiempo (más de ${TIMEOUT_MINUTES} minutos).`);
        }

        throw error;
    }
}

module.exports = {
    verifyChange,
    overflowIssues,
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
    MAX_INSPECTION_CHARS,
    normalize,
    MODEL,
    OLLAMA_URL,
    amountsIn
};

