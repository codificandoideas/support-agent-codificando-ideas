
const MODEL = process.env.OLLAMA_MODEL || "gemma4:e2b";
const OLLAMA_URL =
    process.env.OLLAMA_URL || "http://127.0.0.1:11434/api/chat";
// Sin num_ctx, Ollama recorta en silencio el prompt a su contexto por defecto.
const NUM_CTX = Number(process.env.OLLAMA_NUM_CTX) || 32768;
// Tope de la respuesta: un bucle de generación termina en done_reason "length" (y se reintenta) antes de OLLAMA_TIMEOUT_MS.
// shortcut: 4096 tokens ≈ 4 min a ~17 tok/s en CPU; subirlo si un archivo editado no cabe en la respuesta.
const NUM_PREDICT = Number(process.env.OLLAMA_NUM_PREDICT) || 4096;
// Límite de CADA intento a Ollama (el reintento tiene el suyo): en CPU el primero puede gastar casi todo antes de "length".
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS) || 5 * 60 * 1000;
const TIMEOUT_MINUTES = OLLAMA_TIMEOUT_MS / 60000;
const SHARED_SECTIONS = ["header", "nav", "footer"];
// Tope de caracteres para lo que se manda de la inspección (num_ctx recorta en silencio lo que sobra).
const MAX_INSPECTION_CHARS = 60000;
// performChange agrega esta pista a la instrucción; no es parte del pedido del cliente.
const IMAGE_HINT = "\n\nImagen nueva subida por el cliente";
const clientRequest = instruction => instruction.split(IMAGE_HINT)[0];
const normalize = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// gemma con temperatura baja a veces entra en bucle: Ollama corta con 500 "repeat limit" o done_reason "length".
// Se reintenta una vez con algo más de variación; si vuelve a pasar, se avisa claro. Devuelve message.content.
// Si un intento pasa de OLLAMA_TIMEOUT_MS lanza AbortError (quien llama pone el mensaje).
async function chatOllama(messages) {
    for (const options of [{ temperature: 0.1 }, { temperature: 0.3, repeat_penalty: 1.1 }]) {
        const retry = options.temperature === 0.1;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);
        try {
            const response = await fetch(OLLAMA_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                // think: false: gemma4 "piensa" en inglés cientos de tokens antes del JSON (minutos en CPU) y no se usa.
                body: JSON.stringify({ model: MODEL, stream: false, think: false, format: "json", options: { ...options, num_ctx: NUM_CTX, num_predict: NUM_PREDICT }, messages }),
                signal: controller.signal
            });

            if (!response.ok) {
                const detail = await response.text();
                if (retry && response.status === 500 && /repeat limit/i.test(detail)) continue;
                throw new Error(`Ollama respondió ${response.status}: ${detail.slice(0, 500)}`);
            }

            const data = await response.json();
            if (data.done_reason === "length") {
                if (retry) continue;
                break;
            }
            if (typeof data.message?.content !== "string") {
                throw new Error("La respuesta de Ollama no contiene message.content.");
            }
            return data.message.content;
        } finally {
            clearTimeout(timeout);
        }
    }
    throw new Error("El modelo se cortó dos veces antes de terminar (se repetía o la respuesta no cabía). Prueba con una solicitud más corta o más concreta.");
}

// Nombre de página tal como lo escribe el cliente: "blog/Post.html" → "post". server.js lo usa para elegir páginas en sitios grandes.
const pageName = file => normalize(file.split("/").pop().replace(/\.html?$/i, ""));

const EVERYWHERE = /todas las p[aá]ginas|todo el sitio|cada p[aá]gina/i;
// Pedido explícito sobre una sola página: "en servicios.html", "solo en contacto", "la página de contacto".
// "solo" suelto no cuenta: "cambia solo el color del botón" sigue revisando y propagando header/nav/footer.
function singlePageRequest(instruction, pages) {
    const request = normalize(clientRequest(instruction));
    if (EVERYWHERE.test(request)) return false;
    if (/\.html?\b/.test(request)) return true;
    const names = new Set(pages.map(pageName));
    if (names.has("index")) ["inicio", "principal", "home"].forEach(name => names.add(name));
    return [...request.matchAll(/pagina (?:de la |del |de )?([a-z0-9_-]+)/g), ...request.matchAll(/(?:solo|unicamente) (?:en|para) (?:la |el )?(?:[a-z]+ del? (?:la )?)?([a-z0-9_-]+)/g)]
        .some(match => names.has(match[1]));
}

// Mete elementos mientras quepan en el tope; el resto solo se nombra.
function fitList(items, budget) {
    const kept = [];
    let size = 0;
    for (const item of items) {
        const length = JSON.stringify(item).length;
        if (kept.length && size + length > budget) break;
        kept.push(item);
        size += length;
    }
    return kept;
}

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

async function verifyChange(instruction, beforeInspection, afterInspection, clientContent = "") {
    if (!beforeInspection?.snapshot || !afterInspection?.snapshot) {
        throw new Error("Faltan datos de inspección para verificar el cambio.");
    }

    // Al modelo pequeño solo le llegan completas las páginas que cambiaron; de las demás, un resumen.
    const before = pagesOf(beforeInspection);
    const after = pagesOf(afterInspection);
    const changedPages = Object.keys(after).filter(file =>
        JSON.stringify(before[file]?.snapshot) !== JSON.stringify(after[file].snapshot));
    const detailed = changedPages.length ? changedPages : Object.keys(after).slice(0, 1);
    const unchanged = Object.keys(after).filter(file => !detailed.includes(file)).map(file => ({
        file,
        sinCambios: true,
        browserErrors: after[file].browserErrors,
        failedRequests: after[file].failedRequests
    }));
    // Completas solo las que caben; el resto de las cambiadas va resumido (cada página va ANTES y DESPUÉS: mitad del tope).
    const full = new Set(fitList(detailed.map(file => [after[file], before[file]]), MAX_INSPECTION_CHARS / 2)
        .map((_, i) => detailed[i]));
    const summary = page => page?.snapshot
        ? { title: page.snapshot.title, headings: page.snapshot.headings, sections: page.snapshot.sections, browserErrors: page.browserErrors }
        : page;
    const pick = pages => Object.fromEntries(detailed.map(file => {
        const { shared, ...page } = pages[file] || {};
        // Los campos de medida de <img> son para imageIssues; al modelo solo le van alt/src/current/visible.
        if (page.snapshot?.images) page.snapshot = { ...page.snapshot, images: page.snapshot.images.map(({ alt, src, current, visible }) => ({ alt, src, current, visible })) };
        return [file, full.has(file) ? page : summary(page)];
    }));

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
                    `PÁGINAS MODIFICADAS: ${changedPages.join(", ") || "ninguna visible en la inspección (los archivos sí cambiaron; no lo cuentes como problema solo por eso)"}\n\n` +
                    `INSPECCIÓN ANTES:\n${JSON.stringify(pick(before))}\n\n` +
                    `INSPECCIÓN DESPUÉS:\n${JSON.stringify(pick(after))}` +
                    (unchanged.length ? `\n\nOTRAS PÁGINAS:\n${JSON.stringify(fitList(unchanged, MAX_INSPECTION_CHARS / 4))}` : "")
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
            // Las páginas se abren con file://: lo externo (CDN, fuentes, analytics) falla con la red y no es del cambio.
            // shortcut: un absoluto al dominio publicado (canonical) cuenta como externo; pasar ese host desde browser.js si da falsos aprobados.
            const ownSite = request.error === "Enlace a una página que no existe" || /^file:/i.test(request.url);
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

        const sharedIssues = sharedSectionIssues(instruction, before, after);
        if (sharedIssues.length) {
            result.approved = false;
            result.issues.push(...sharedIssues);
        }

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`La verificación superó el límite de ${TIMEOUT_MINUTES} minutos.`);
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
    // Las relevantes completas; las demás resumidas mientras quepan en el tope.
    const entries = Object.entries(pages).map(([file, { shared, ...page }]) => [file, relevant.includes(file) || !page.snapshot
        ? page
        : { title: page.snapshot.title, headings: page.snapshot.headings, bodyText: page.snapshot.bodyText.slice(0, 1500) }]);
    const state = Object.fromEntries([
        ...entries.filter(([file]) => relevant.includes(file)),
        ...fitList(entries.filter(([file]) => !relevant.includes(file)), MAX_INSPECTION_CHARS / 2)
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
- Si hay errores del navegador o falló la inspección, no apruebes.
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

        // Los errores reales del navegador tienen prioridad, pero solo los de las páginas de la solicitud.
        if (
            inspection.success !== true ||
            // Un enlace roto que ya existía es contenido del sitio, no un fallo del navegador.
            relevant.some(file => pages[file].browserErrors?.length > 0 ||
                pages[file].failedRequests?.some(request => request.error !== "Enlace a una página que no existe"))
        ) {
            result.approved = false;
            result.issues.push(
                "La inspección detectó errores del navegador o solicitudes fallidas."
            );
        }

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error(`La verificación superó el límite de ${TIMEOUT_MINUTES} minutos.`);
        }

        throw error;
    }
}

module.exports = {
    verifyChange,
    overflowIssues,
    verifyCurrentState,
    singlePageRequest,
    pageName,
    clientRequest,
    chatOllama,
    TIMEOUT_MINUTES,
    NUM_PREDICT,
    IMAGE_HINT
};

