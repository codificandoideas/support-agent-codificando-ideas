
const MODEL = process.env.OLLAMA_MODEL || "gemma4:e2b";
const OLLAMA_URL =
    process.env.OLLAMA_URL || "http://127.0.0.1:11434/api/chat";

async function verifyChange(instruction, beforeInspection, afterInspection) {
    if (!beforeInspection?.snapshot || !afterInspection?.snapshot) {
        throw new Error("Faltan datos de inspección para verificar el cambio.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000);

    try {
        const response = await fetch(OLLAMA_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                model: MODEL,
                stream: false,
                format: "json",
                options: {
                    temperature: 0.1
                },
                messages: [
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
                            `INSPECCIÓN ANTES:\n${JSON.stringify(beforeInspection)}\n\n` +
                            `INSPECCIÓN DESPUÉS:\n${JSON.stringify(afterInspection)}`
                    }
                ]
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            const detail = await response.text();
            throw new Error(
                `Ollama respondió ${response.status}: ${detail.slice(0, 500)}`
            );
        }

        const data = await response.json();

        if (typeof data.message?.content !== "string") {
            throw new Error("Ollama no devolvió contenido para la verificación.");
        }

        let result;

        try {
            result = JSON.parse(data.message.content);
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

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error("La verificación superó el límite de 5 minutos.");
        }

        throw error;

    } finally {
        clearTimeout(timeout);
    }
}


async function verifyCurrentState(instruction, inspection) {
    if (!inspection?.snapshot) {
        throw new Error("No hay una inspección válida del sitio actual.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000);

    try {
        const response = await fetch(OLLAMA_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                model: MODEL,
                stream: false,
                format: "json",
                options: {
                    temperature: 0.1
                },
                messages: [
                    {
                        role: "system",
                        content: `Eres un verificador de solicitudes de mantenimiento web.

Debes comprobar si el estado ACTUAL del sitio ya cumple completamente la solicitud del usuario.

REGLAS:
- Evalúa el DOM, textos visibles y estilos recopilados.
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
                            `ESTADO ACTUAL DEL SITIO:\n${JSON.stringify(inspection)}`
                    }
                ]
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            const detail = await response.text();
            throw new Error(
                `Ollama respondió ${response.status}: ${detail.slice(0, 500)}`
            );
        }

        const data = await response.json();

        if (typeof data.message?.content !== "string") {
            throw new Error("Ollama no devolvió contenido para verificar.");
        }

        let result;

        try {
            result = JSON.parse(data.message.content);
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

        // Los errores reales del navegador tienen prioridad.
        if (
            inspection.success !== true ||
            inspection.browserErrors?.length > 0 ||
            inspection.failedRequests?.length > 0
        ) {
            result.approved = false;
            result.issues.push(
                "La inspección detectó errores del navegador o solicitudes fallidas."
            );
        }

        return result;

    } catch (error) {
        if (error.name === "AbortError") {
            throw new Error("La verificación superó el límite de 5 minutos.");
        }

        throw error;

    } finally {
        clearTimeout(timeout);
    }
}

module.exports = {
    verifyChange,
    verifyCurrentState
};

