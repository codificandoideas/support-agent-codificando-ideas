
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");

const ROOT_DIR = path.resolve(__dirname, "..");
// Origen fijo e inexistente (.invalid nunca resuelve): fetch/XHR del sitio funcionan (file:// los bloquea) y las URLs
// absolutas son iguales en "before" y en cada intento, así que la firma de header/nav/footer se puede comparar.
// https y no http: con http no hay contexto seguro (crypto.randomUUID, crypto.subtle...) y el sitio publicado sí lo tiene.
const SITE_ORIGIN = "https://sitio.invalid";
// shortcut: route.fulfill no transmite por partes; los archivos más grandes (videos) se sirven vacíos. Un servidor local real si hay que inspeccionarlos.
const MAX_FULFILL_BYTES = 20 * 1024 * 1024;

const SITE_DIR = path.resolve(
    process.env.AGENT_SITE_DIR || path.join(ROOT_DIR, "sitio")
);

const SCREENSHOT_DIR = path.resolve(
    process.env.AGENT_SCREENSHOT_DIR || path.join(ROOT_DIR, "screenshots")
);

// Tras el load casi todas ya cargaron; la espera extra queda muy por debajo de los 30 s de carga de la página.
// shortcut: se suma al goto (hasta ~35 s por página en el peor caso); descontarla del mismo presupuesto si eso molesta.
const IMAGE_WAIT_MS = 5000;

// Un while(true) en el sitio cuelga page.evaluate sin límite y deja el candado tomado. Las pruebas lo bajan con AGENT_INSPECT_TIMEOUT_MS.
const INSPECT_TIMEOUT_MS = Number(process.env.AGENT_INSPECT_TIMEOUT_MS) || 90 * 1000;

async function inspectSite(stage = "before", options = {}) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(stage)) {
        throw new Error("Nombre de inspección no válido.");
    }

    const siteDir = path.resolve(options.siteDir || SITE_DIR);
    const screenshotRoot = path.resolve(
        options.screenshotDir || SCREENSHOT_DIR
    );
    // Varias páginas: cada una se inspecciona por separado; la primera da snapshot/pageInfo/screenshot como antes.
    const files = (options.pages || ["index.html"]).filter(file => {
        const absolute = path.resolve(siteDir, file);
        return absolute.startsWith(siteDir + path.sep) && fs.existsSync(absolute);
    });

    if (files.length === 0) {
        throw new Error("No se encontró sitio/index.html");
    }

    const screenshotDir = path.join(
        screenshotRoot,
        stage
    );

    fs.mkdirSync(screenshotDir, { recursive: true });

    // Sin timeout, un Chromium que no arranca esperaría los 180 s de Playwright con el candado tomado.
    const browser = await chromium.launch({
        headless: true,
        timeout: INSPECT_TIMEOUT_MS
    });

    const screenshotPath = path.join(
        screenshotDir,
        `${stage}.png`
    );

    const inspectPage = async (file, first) => {
        const page = await browser.newPage({
            viewport: {
                width: 1366,
                height: 768
            }
        });

        const browserErrors = [];
        const failedRequests = [];

        // Un error dentro de un listener de Playwright no tiene quién lo capture y tumba el servidor entero.
        const safe = listener => (...args) => {
            try {
                listener(...args);
            } catch {
                // Un evento perdido solo empeora el reporte; caerse deja sin agente a todos los clientes.
            }
        };

        page.on("pageerror", safe(error => {
            browserErrors.push(error.message);
        }));

        page.on("console", safe(message => {
            if (message.type() === "error") {
                browserErrors.push(message.text());
            }
        }));

        page.on("requestfailed", safe(request => {
            failedRequests.push({
                url: request.url(),
                error: request.failure()?.errorText || "Error desconocido"
            });
        }));

        page.on("response", safe(response => {
            if (response.status() >= 400) {
                failedRequests.push({
                    url: response.url(),
                    status: response.status()
                });
            }
        }));

        // Todo SITE_ORIGIN se sirve desde siteDir, como en el hosting; lo externo (CDN, fuentes) sigue a la red.
        // Nunca route.continue(): sitio.invalid no resuelve. El pathname llega codificado ("/..%2f..%2fetc/passwd"):
        // se decodifica antes de comprobar que no sale de siteDir.
        await page.route(url => url.origin === SITE_ORIGIN, async route => {
            try {
                // "%E0%A4%A" (mal codificada) hace lanzar a decodeURIComponent: cae al catch y da 404.
                let target = path.join(siteDir, decodeURIComponent(new URL(route.request().url()).pathname));
                // Una carpeta ("blog/") sirve su index.html, como en el hosting.
                if (fs.existsSync(target) && fs.statSync(target).isDirectory()) target = path.join(target, "index.html");
                // realpath: un enlace simbólico dentro del sitio no puede servir archivos de fuera (fetch los leería).
                const real = fs.existsSync(target) ? fs.realpathSync(target) : "";
                const stat = real.startsWith(fs.realpathSync(siteDir) + path.sep) && fs.statSync(real);
                if (!stat || !stat.isFile()) return await route.fulfill({ status: 404 });
                if (stat.size > MAX_FULFILL_BYTES) return await route.fulfill({ status: 200, body: "" });
                // Sin charset en la respuesta Chromium lee el HTML como windows-1252; file:// lo detectaba como UTF-8.
                const html = /\.html?$/i.test(real) && !/<meta[^>]+charset/i.test(fs.readFileSync(real, "latin1").slice(0, 2048));
                return await route.fulfill({ path: real, ...(html && { contentType: "text/html; charset=utf-8" }) });
            } catch {
                // Si tampoco se puede responder (página ya cerrada), no queda nada que hacer con esa petición.
                await route.fulfill({ status: 404 }).catch(() => {});
            }
        });

        const siteURL = SITE_ORIGIN + "/" + file.split("/").map(encodeURIComponent).join("/");

        await page.goto(siteURL, {
            waitUntil: "load",
            timeout: 30000
        });

        // Las imágenes que siguen cargando (lazy dentro de pantalla, lentas) se esperan acotado: si vence, se leen como estén.
        // Las lazy fuera de pantalla no se piden: esperarlas solo gastaría el tope en cada página.
        await page.evaluate(limit => Promise.race([
            Promise.all(Array.from(document.images)
                .filter(image => !image.complete && image.getClientRects().length > 0 && (image.loading !== "lazy" || image.getBoundingClientRect().top < innerHeight))
                .map(image => new Promise(resolve => {
                    image.addEventListener("load", resolve, { once: true });
                    image.addEventListener("error", resolve, { once: true });
                }))),
            new Promise(resolve => setTimeout(resolve, limit))
        ]), IMAGE_WAIT_MS);

        // Solo la primera página lleva captura: el verificador recibe el DOM, no la imagen.
        if (first) {
            await page.screenshot({
                path: screenshotPath,
                fullPage: true
            });
        }

        const snapshot = await page.evaluate(() => {
            // El pedido suele venir en hex (#0055cc); getComputedStyle da rgb(0, 85, 204). Los transparentes quedan en rgba().
            function hex(color) {
                const match = /^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/.exec(color);
                return match && (match[4] ?? "1") === "1"
                    ? "#" + match.slice(1, 4).map(n => Number(n).toString(16).padStart(2, "0")).join("")
                    : color;
            }

            // Rutas de la página relativas a su carpeta: https://sitio.invalid/blog/img/a.png → img/a.png (otras propias quedan "/x").
            const base = location.href.replace(/[^/]*$/, "");
            const relative = url => url && url.split(base).join("").split(location.origin).join("");

            function getText(element) {
                return (element.innerText || element.textContent || "")
                    .trim()
                    .replace(/\s+/g, " ")
                    .slice(0, 250);
            }

            // box: medidas para verificar "más grande" o "más espacio" (no en enlaces: son muchos y el tope de contexto es chico).
            function describeElements(selector, limit = 50, box = false) {
                return Array.from(document.querySelectorAll(selector))
                    .slice(0, limit)
                    .map(element => {
                        const style = getComputedStyle(element);

                        return {
                            tag: element.tagName.toLowerCase(),
                            id: element.id || null,
                            className: typeof element.className === "string"
                                ? element.className
                                : null,
                            text: getText(element),
                            visible: element.getClientRects().length > 0,
                            background: hex(style.backgroundColor),
                            color: hex(style.color),
                            // Lo que Solo editar permite cambiar y no se ve en el texto: destino del enlace e imagen de fondo.
                            href: element.getAttribute("href") ?? undefined,
                            backgroundImage: style.backgroundImage === "none" ? undefined : relative(style.backgroundImage),
                            ...(box && { fontSize: style.fontSize, margin: style.margin, padding: style.padding, width: Math.round(element.getBoundingClientRect().width) })
                        };
                    });
            }

            const headings = Array.from(
                document.querySelectorAll("h1, h2, h3, h4, h5, h6")
            ).map(element => ({
                tag: element.tagName.toLowerCase(),
                text: getText(element),
                color: hex(getComputedStyle(element).color),
                fontSize: getComputedStyle(element).fontSize,
                margin: getComputedStyle(element).margin
            }));

            const images = Array.from(
                document.querySelectorAll("img")
            ).slice(0, 50).map(image => ({
                alt: image.alt,
                src: image.getAttribute("src"),
                // La que se muestra de verdad: srcset, <source> de <picture> o data-src ya cargado por el lazy-load.
                current: relative(image.currentSrc) || undefined,
                visible: image.getClientRects().length > 0,
                // Para detectar imágenes rotas (complete y naturalWidth 0), deformadas u ocultas tras un cambio.
                complete: image.complete,
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                width: Math.round(image.getBoundingClientRect().width),
                height: Math.round(image.getBoundingClientRect().height),
                objectFit: getComputedStyle(image).objectFit
            }));

            const inputs = Array.from(
                document.querySelectorAll("input, textarea, select")
            ).slice(0, 50).map(element => ({
                tag: element.tagName.toLowerCase(),
                type: element.type || null,
                name: element.name || null,
                placeholder: element.placeholder || null,
                id: element.id || null
            }));

            const meta = Object.fromEntries(Array.from(document.querySelectorAll("meta[name], meta[property]"),
                element => [element.getAttribute("name") || element.getAttribute("property"), (element.content || "").slice(0, 200)]));

            const hero = document.querySelector(".hero");
            const button = document.querySelector("button");

            return {
                url: location.href,
                title: document.title,

                bodyText: document.body.innerText
                    .trim()
                    .slice(0, 12000),

                headings,

                buttons: describeElements(
                    "button, [role='button']", 50, true
                ),

                links: describeElements("a"),

                sections: describeElements(
                    "main, section, header, footer, nav", 50, true
                ),

                images,
                inputs,

                // Mapas/videos, colores de párrafos, metadatos, destino de formularios y JSON-LD: cambios que no se ven en el texto.
                iframes: Array.from(document.querySelectorAll("iframe"), frame => frame.getAttribute("src") || frame.getAttribute("data-src")),
                paragraphColors: [...new Set(Array.from(document.querySelectorAll("p"), element => hex(getComputedStyle(element).color)))],
                // Un aviso o tarjeta con fondo propio: sin medirlo, el verificador rechazaba el cambio de color pedido.
                // shortcut: solo los primeros 30; en una página con más, el verificador decide con el código que cambió.
                backgrounds: Array.from(document.querySelectorAll("p, div, li, span, article, aside, blockquote, td, th"),
                    element => [element, hex(getComputedStyle(element).backgroundColor)])
                    .filter(([, background]) => background !== "rgba(0, 0, 0, 0)").slice(0, 30)
                    .map(([element, background]) => ({ className: element.getAttribute("class") || "", text: getText(element).slice(0, 60), background })),
                meta,
                forms: Array.from(document.querySelectorAll("form[action]"), form => form.getAttribute("action")),
                jsonLd: Array.from(document.querySelectorAll('script[type="application/ld+json"]'), script => script.textContent.replace(/\s+/g, " ").trim().slice(0, 1500)),

                pageInfo: {
                    heading: document.querySelector("h1")
                        ?.textContent.trim() ?? null,

                    buttonText: button
                        ?.textContent.trim() ?? null,

                    heroBackground: hero
                        ? hex(getComputedStyle(hero).backgroundColor)
                        : null,

                    buttonBackground: button
                        ? hex(getComputedStyle(button).backgroundColor)
                        : null,

                    pageTitle: document.title
                }
            };
        });

        // Playwright no sigue los <a>: un enlace a una página del sitio que no existe se detecta aquí.
        // Relativos y desde la raíz (SITE_ORIGIN), y absolutos al dominio propio del sitio (canonical u og:url).
        const { links: allLinks, own } = await page.evaluate(() => ({
            links: Array.from(document.querySelectorAll("a[href]"), link => link.href),
            own: [document.querySelector("link[rel~=canonical]")?.href, document.querySelector("meta[property='og:url']")?.content]
        }));
        const host = url => { try { return new URL(url).host.replace(/^www\./, ""); } catch { return null; } };
        // Raíz publicada: el canonical de blog/post.html en https://x.com/mi-sitio/blog/post.html da /mi-sitio/.
        // Si no termina en la ruta de la página (ni en carpeta/ ni sin .html), sus enlaces absolutos no se revisan.
        const roots = own.flatMap(url => {
            try {
                const { protocol, pathname } = new URL(url);
                const decoded = decodeURIComponent(pathname);
                const suffix = [file, file.replace(/(^|\/)index\.html?$/i, "$1"), file.replace(/\.html?$/i, "")]
                    .find(end => decoded.endsWith("/" + end));
                return /^https?:$/.test(protocol) && suffix != null ? [{ host: host(url), base: decoded.slice(0, decoded.length - suffix.length) }] : [];
            } catch {
                return [];
            }
        });
        for (const href of new Set(allLinks)) {
            let target;
            try {
                const url = new URL(href);
                const decoded = /^https?:$/.test(url.protocol) ? decodeURIComponent(url.pathname) : "";
                const root = roots.find(root => root.host === host(href) && decoded.startsWith(root.base));
                if (root) {
                    target = path.join(siteDir, decoded.slice(root.base.length) || "/");
                } else if (url.origin === SITE_ORIGIN) {
                    target = path.join(siteDir, decoded);
                } else {
                    // Otro dominio, mailto:, tel:...: no son páginas del sitio. Un % mal formado lanza y se salta igual.
                    continue;
                }
            } catch {
                continue;
            }
            // Un ".." de más (codificado como %2f) puede sacar la ruta de siteDir: se busca dentro del sitio.
            if (!target.startsWith(siteDir + path.sep)) target = path.join(siteDir, target);
            const isFile = file => fs.existsSync(file) && fs.statSync(file).isFile();
            // Una carpeta ("blog/") sirve su index.html (o blog.html con URLs limpias). "/contacto" sin extensión puede ser una ruta del servidor: no se revisa.
            const exists = /[\\/]$/.test(target) ? isFile(path.join(target, "index.html")) || isFile(target.replace(/[\\/]+$/, "") + ".html")
                : /\.html?$/i.test(target) ? isFile(target) : true;
            if (!exists) failedRequests.push({ url: href, error: "Enlace a una página que no existe" });
        }

        // Firma completa de header/nav/footer (texto + URLs absolutas): "../contacto.html" y "contacto.html" dan lo mismo.
        const shared = await page.evaluate(() => Object.fromEntries(["header", "nav", "footer"].map(tag => {
            const element = document.querySelector(tag);
            // También fondos de CSS y fondos lazy (data-bg...): un logo de fondo cambiado solo en una página se nota.
            const absolute = url => { try { return new URL(url, document.baseURI).href; } catch { return url; } };
            return [tag, element && [element.innerText.replace(/\s+/g, " ").trim(),
                ...Array.from(element.querySelectorAll("a[href], img[src]"), node => node.href || node.src),
                ...Array.from(element.querySelectorAll("*"), node => [getComputedStyle(node).backgroundImage,
                    ...["data-src", "data-bg", "data-background", "data-setbg", "data-background-image", "data-image-src"] // LAZY_BG_ATTRS de server.js
                        .filter(attr => node.hasAttribute(attr)).map(attr => absolute(node.getAttribute(attr)))]
                    .filter(value => value && value !== "none").join(" ")).filter(Boolean)].join("|")];
        })));

        // Un margen o ancho de más se nota primero como scroll horizontal; en celular (375 px) es donde más se rompe.
        const overflows = () => page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
        const overflow = { desktop: await overflows() };
        // Sin <meta name=viewport> el celular dibuja la página a 980 px: medirla a 375 daría falsos desbordes.
        if (await page.evaluate(() => !!document.querySelector('meta[name="viewport"]'))) {
            // Lo que cargue o falle al pasar a celular (fondos de @media, handlers de resize) compite con page.close: no se registra.
            page.removeAllListeners();
            await page.setViewportSize({ width: 375, height: 800 });
            overflow.mobile = await overflows();
        }
        snapshot.overflow = overflow;

        await page.close();
        return { snapshot, browserErrors, failedRequests, shared };
    };

    // Tope por página: una subpágina lenta o colgada cae en el aviso de abajo como antes; index.html sigue siendo fatal.
    // shortcut: el total escala con las páginas (N × tope) y una colgada sigue girando hasta browser.close; acotar también el total si retiene el candado.
    const capped = (file, first) => {
        let timer;
        const inspection = inspectPage(file, first);
        // Si gana el tope, inspection falla después al cerrarse el navegador: sin este catch sería un rechazo sin capturar.
        inspection.catch(() => {});
        return Promise.race([inspection, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("La página no respondió a tiempo.")), INSPECT_TIMEOUT_MS);
        })]).finally(() => clearTimeout(timer));
    };

    try {
        const pages = {};
        for (const [i, file] of files.entries()) {
            // Fuera del try: el tope total del cambio corta la inspección, no cuenta como una página que no cargó.
            options.signal?.throwIfAborted();
            try {
                pages[file] = await capped(file, i === 0);
            } catch (error) {
                // Una subpágina que no carga (iframe colgado, sin red) no bloquea el resto; index.html sí debe cargar.
                if (i === 0) throw error;
                pages[file] = { snapshot: null, browserErrors: [`No se pudo cargar la página: ${error.message.split("\n")[0]}`], failedRequests: [], shared: {} };
            }
        }
        const { snapshot } = pages[files[0]];

        return {
            success: true,
            stage,
            screenshot: screenshotPath,
            pageInfo: snapshot.pageInfo,
            snapshot,
            pages,
            // Errores de todas las páginas, marcados con la página donde ocurren.
            browserErrors: files.flatMap(file => pages[file].browserErrors.map(error => `${file}: ${error}`)),
            failedRequests: files.flatMap(file => pages[file].failedRequests.map(request => ({ ...request, page: file })))
        };
    } finally {
        // shortcut: si close no responde en 5 s el Chromium queda huérfano (Browser no expone el pid); usar launchServer y matarlo si pasa.
        await Promise.race([browser.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    }
}

module.exports = { inspectSite, SITE_ORIGIN };

if (require.main === module) {
    const stage = process.argv[2] || "before";

    inspectSite(stage)
        .then(result => {
            console.log(JSON.stringify(result, null, 2));
        })
        .catch(error => {
            console.error("Error en Playwright:", error.message);
            process.exitCode = 1;
        });
}


