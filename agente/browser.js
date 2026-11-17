
const { chromium } = require("playwright");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const ROOT_DIR = path.resolve(__dirname, "..");

const SITE_DIR = path.resolve(
    process.env.AGENT_SITE_DIR || path.join(ROOT_DIR, "sitio")
);

const SCREENSHOT_DIR = path.resolve(
    process.env.AGENT_SCREENSHOT_DIR || path.join(ROOT_DIR, "screenshots")
);

async function inspectSite(stage = "before", options = {}) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(stage)) {
        throw new Error("Nombre de inspección no válido.");
    }

    const siteDir = path.resolve(options.siteDir || SITE_DIR);
    const screenshotRoot = path.resolve(
        options.screenshotDir || SCREENSHOT_DIR
    );
    const siteFile = path.join(siteDir, "index.html");

    if (!fs.existsSync(siteFile)) {
        throw new Error("No se encontró sitio/index.html");
    }

    const screenshotDir = path.join(
        screenshotRoot,
        stage
    );

    fs.mkdirSync(screenshotDir, { recursive: true });

    const browser = await chromium.launch({
        headless: true
    });

    try {
        const page = await browser.newPage({
            viewport: {
                width: 1366,
                height: 768
            }
        });

        const browserErrors = [];
        const failedRequests = [];

        page.on("pageerror", error => {
            browserErrors.push(error.message);
        });

        page.on("console", message => {
            if (message.type() === "error") {
                browserErrors.push(message.text());
            }
        });

        page.on("requestfailed", request => {
            failedRequests.push({
                url: request.url(),
                error: request.failure()?.errorText || "Error desconocido"
            });
        });

        page.on("response", response => {
            if (response.status() >= 400) {
                failedRequests.push({
                    url: response.url(),
                    status: response.status()
                });
            }
        });

        const siteURL = pathToFileURL(siteFile).href;

        await page.goto(siteURL, {
            waitUntil: "load",
            timeout: 30000
        });

        const screenshotPath = path.join(
            screenshotDir,
            `${stage}.png`
        );

        await page.screenshot({
            path: screenshotPath,
            fullPage: true
        });

        const snapshot = await page.evaluate(() => {
            function getText(element) {
                return (element.innerText || element.textContent || "")
                    .trim()
                    .replace(/\s+/g, " ")
                    .slice(0, 250);
            }

            function describeElements(selector, limit = 50) {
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
                            background: style.backgroundColor,
                            color: style.color
                        };
                    });
            }

            const headings = Array.from(
                document.querySelectorAll("h1, h2, h3, h4, h5, h6")
            ).map(element => ({
                tag: element.tagName.toLowerCase(),
                text: getText(element)
            }));

            const images = Array.from(
                document.querySelectorAll("img")
            ).slice(0, 50).map(image => ({
                alt: image.alt,
                src: image.getAttribute("src"),
                visible: image.getClientRects().length > 0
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
                    "button, [role='button']"
                ),

                links: describeElements("a"),

                sections: describeElements(
                    "main, section, header, footer, nav"
                ),

                images,
                inputs,

                pageInfo: {
                    heading: document.querySelector("h1")
                        ?.textContent.trim() ?? null,

                    buttonText: button
                        ?.textContent.trim() ?? null,

                    heroBackground: hero
                        ? getComputedStyle(hero).backgroundColor
                        : null,

                    buttonBackground: button
                        ? getComputedStyle(button).backgroundColor
                        : null,

                    pageTitle: document.title
                }
            };
        });

        return {
            success: true,
            stage,
            screenshot: screenshotPath,
            pageInfo: snapshot.pageInfo,
            snapshot,
            browserErrors,
            failedRequests
        };

    } finally {
        await browser.close();
    }
}

module.exports = { inspectSite };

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


