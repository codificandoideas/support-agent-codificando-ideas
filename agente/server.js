const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

const { inspectSite } = require("./browser");
const {
  verifyChange,
  verifyCurrentState
} = require("./changeVerifier");
const { verifyFileIntegrity } = require("./changeIntegrity");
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

const PORT = Number(process.env.AGENT_PORT || 3000);
const MODEL = process.env.OLLAMA_MODEL || "gemma4:e2b";
const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434/api/chat";

const ALLOWED_EXTENSIONS = new Set([".html", ".css", ".js"]);
const MAX_FILES = 30;
const MAX_FILE_CHARS = 50000;
const MAX_TOTAL_CHARS = 120000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
// La imagen viaja en base64 dentro del JSON (~4/3 de su tamaño).
const MAX_REQUEST_BYTES = 12000 + Math.ceil(MAX_IMAGE_BYTES * 4 / 3);
// Solo editar: el agente solo puede cambiar textos del HTML y src/alt de <img>. AGENT_EDIT_ONLY=0 lo desactiva.
const EDIT_ONLY = process.env.AGENT_EDIT_ONLY !== "0";
const EDIT_ONLY_RULE = EDIT_ONLY
  ? `
- SOLO EDITAR: únicamente puedes cambiar textos visibles del HTML y el src/alt de etiquetas <img> existentes. No agregues, quites ni muevas etiquetas, no cambies otros atributos y no modifiques archivos CSS ni JS. Si la solicitud requiere más que eso, no hagas cambios y explícalo en "limitations".`
  : "";
const MAX_CHANGES = 12;

function send(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(data, null, 2));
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

    if (stat.isDirectory()) {
      if (["assets", "node_modules", "dist", "build", ".git"].includes(entry.name)) {
        continue;
      }
      output.push(...collectSiteFiles(absolute, relative));
      continue;
    }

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
  if (fileNames.length > MAX_FILES) {
    throw new Error(`El sitio contiene ${fileNames.length} archivos permitidos; el máximo es ${MAX_FILES}.`);
  }

  const files = {};
  let total = 0;

  for (const relative of fileNames) {
    const absolute = path.join(siteDir, relative);
    const content = fs.readFileSync(absolute, "utf8");

    if (content.length > MAX_FILE_CHARS) {
      throw new Error(`El archivo ${relative} supera el límite de ${MAX_FILE_CHARS} caracteres.`);
    }

    total += content.length;
    files[relative] = content;
  }

  if (total > MAX_TOTAL_CHARS) {
    throw new Error(`El contenido del sitio supera el límite de ${MAX_TOTAL_CHARS} caracteres.`);
  }

  return files;
}

function parseModelJson(content) {
  try {
    return JSON.parse(content);
  } catch {
    throw new Error("Ollama devolvió una respuesta que no es JSON válido.");
  }
}

async function askOllama(messages) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5 * 60 * 1000);

  try {
    const response = await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        stream: false,
        format: "json",
        options: { temperature: 0.1 },
        messages
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`Ollama respondió ${response.status}: ${detail.slice(0, 500)}`);
    }

    const data = await response.json();
    if (!data.message || typeof data.message.content !== "string") {
      throw new Error("La respuesta de Ollama no contiene message.content.");
    }

    return parseModelJson(data.message.content);
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Ollama tardó más de 5 minutos en responder.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function buildEditorPrompt(instruction, files) {
  return [
    {
      role: "system",
      content: `Eres un agente de mantenimiento web. Debes modificar un sitio existente usando únicamente los archivos proporcionados.

REGLAS OBLIGATORIAS:
- Analiza toda la solicitud y todos los archivos antes de decidir.
- Divide mentalmente la solicitud en tareas pequeñas y asegúrate de cubrir TODAS.
- Devuelve el contenido COMPLETO de cada archivo que realmente necesite cambios; no devuelvas fragmentos ni parches.
- Conserva todo el código y contenido que no sea necesario modificar.
- No inventes archivos ni rutas. Solo puedes editar archivos que aparezcan en los archivos proporcionados.
- No agregues dependencias, bibliotecas externas ni llamadas de red.
- No ejecutes comandos. No incluyas instrucciones para ejecutar comandos.
- Si una petición no puede realizarse con los archivos disponibles, explica la limitación en "explanation" y no finjas que se hizo.
- No cambies el título de la pestaña si el usuario pidió cambiar un encabezado visible (h1, h2, etc.).
- Antes de responder, comprueba mentalmente que cada parte de la solicitud esté reflejada en el contenido final.
- Devuelve exclusivamente JSON con esta estructura:
{
  "explanation": "resumen en español",
  "changes": [
    { "file": "ruta/relativa/permitida", "content": "contenido completo del archivo" }
  ],
  "completedTasks": ["tarea que sí quedó reflejada"],
  "limitations": ["limitación real, si existe"]
}
- Si no hay cambios necesarios, devuelve "changes": [].${EDIT_ONLY_RULE}
`
    },
    {
      role: "user",
      content: `SOLICITUD DEL USUARIO:\n${instruction}\n\nARCHIVOS ACTUALES:\n${JSON.stringify(files)}`
    }
  ];
}

// Etiquetas, comentarios y bloques <script>/<style> completos: todo lo que no es texto.
const HTML_TOKENS = /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>|<[^>]*>/gi;
const IMG_EDITABLE_ATTRS = /\s(?:src|alt|srcset)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const IMG_SRC = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

function htmlSkeleton(html) {
  return (html.match(HTML_TOKENS) || [])
    .map(tag => (/^<img\b/i.test(tag) ? tag.replace(IMG_EDITABLE_ATTRS, "") : tag)
      .replace(/\s+/g, " ")
      .replace(/\s*\/?>$/, ">"))
    .join("\n");
}

function imageSources(html) {
  return [...html.matchAll(IMG_SRC)].map(match => match[1] ?? match[2] ?? match[3]);
}

function editOnlyIssues(originalFiles, changes, uploadedImage = null) {
  const knownImages = new Set(Object.values(originalFiles).flatMap(imageSources));
  if (uploadedImage) knownImages.add(uploadedImage);

  const issues = [];
  for (const { file, content } of changes) {
    if (path.extname(file).toLowerCase() !== ".html") {
      issues.push(`${file}: solo se pueden editar textos e imágenes del HTML, no CSS ni JS.`);
      continue;
    }
    if (htmlSkeleton(content) !== htmlSkeleton(originalFiles[file])) {
      issues.push(`${file}: se agregaron, quitaron o cambiaron etiquetas o atributos; solo se permite cambiar textos y el src/alt de imágenes.`);
    }
    for (const src of imageSources(content)) {
      if (!knownImages.has(src)) {
        issues.push(`${file}: la imagen "${src}" no es del sitio ni la subió el cliente.`);
      }
    }
  }
  return issues;
}

async function reviewChanges(instruction, before, changes, uploadedImage = null) {
  if (EDIT_ONLY) {
    const issues = editOnlyIssues(before, changes, uploadedImage);
    if (issues.length) {
      return { approved: false, issues, review: "La propuesta cambia más que textos e imágenes." };
    }
  }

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
No ejecutes ni propongas comandos.`
    },
    {
      role: "user",
      content: `SOLICITUD:\n${instruction}\n\nANTES:\n${JSON.stringify(before)}\n\nDESPUÉS PROPUESTO:\n${JSON.stringify(changes)}`
    }
  ]);
}

async function repairChanges(instruction, before, proposed, issues) {
  return askOllama([
    {
      role: "system",
      content: `Corrige una propuesta de cambios web que un revisor encontró incompleta.
Devuelve exclusivamente JSON con:
{
  "explanation": "resumen en español",
  "changes": [{"file":"ruta existente","content":"contenido COMPLETO corregido"}],
  "completedTasks": ["..."],
  "limitations": []
}
Solo modifica archivos que existan en el conjunto proporcionado. Conserva todo lo que no necesite cambiar. Atiende todos los problemas del revisor y todas las partes de la solicitud.${EDIT_ONLY_RULE}`
    },
    {
      role: "user",
      content: `SOLICITUD ORIGINAL:\n${instruction}\n\nARCHIVOS ANTES:\n${JSON.stringify(before)}\n\nPROPUESTA INCOMPLETA:\n${JSON.stringify(proposed)}\n\nPROBLEMAS DETECTADOS:\n${JSON.stringify(issues)}`
    }
  ]);
}

function validateChanges(plan, originalFiles) {
  if (!plan || !Array.isArray(plan.changes)) {
    throw new Error("El agente devolvió un plan inválido: falta changes.");
  }
  if (plan.changes.length > MAX_CHANGES) {
    throw new Error(`El agente propuso más de ${MAX_CHANGES} archivos.`);
  }

  const allowed = new Set(Object.keys(originalFiles));
  const seen = new Set();
  const normalized = [];

  for (const change of plan.changes) {
    if (!change || typeof change.file !== "string" || typeof change.content !== "string") {
      throw new Error("Cada cambio debe incluir file y content como texto.");
    }

    const file = change.file.replaceAll("\\", "/");
    if (
      file.startsWith("/") ||
      file.split("/").includes("..") ||
      !allowed.has(file) ||
      !ALLOWED_EXTENSIONS.has(path.extname(file).toLowerCase())
    ) {
      throw new Error(`Ruta no permitida o inexistente: ${change.file}`);
    }
    if (seen.has(file)) {
      throw new Error(`El agente devolvió el archivo duplicado: ${file}`);
    }
    if (change.content.length > MAX_FILE_CHARS) {
      throw new Error(`El contenido propuesto para ${file} supera el límite permitido.`);
    }

    seen.add(file);
    if (change.content !== originalFiles[file]) {
      normalized.push({ file, content: change.content });
    }
  }

  return normalized;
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
  return restoreFiles({
    backupPath,
    originalFiles,
    siteDir,
    collectSiteFiles
  });
}

async function performChange(instruction, siteDir = SITE_DIR, image = null) {
  let uploadedImage = null;
  if (image) {
    uploadedImage = `assets/uploads/${crypto.randomBytes(8).toString("hex")}.${image.ext}`;
    fs.mkdirSync(path.join(siteDir, "assets", "uploads"), { recursive: true });
    fs.writeFileSync(path.join(siteDir, uploadedImage), image.buffer);
    instruction += `\n\nImagen nueva subida por el cliente: ${uploadedImage}. Úsala como src de la imagen que corresponda.`;
  }

  const originalFiles = readSite(siteDir);

  // 1. Inspeccionar el sitio antes de modificarlo.
  const beforeInspection = await inspectSite("before", { siteDir });

  if (!beforeInspection?.snapshot) {
    throw new Error("No se pudo inspeccionar el sitio antes del cambio.");
  }

  // 2. Solicitar una propuesta a Ollama.
  let plan = await askOllama(
    buildEditorPrompt(instruction, originalFiles)
  );

  let changes = validateChanges(plan, originalFiles);

  
if (changes.length === 0) {
  // Comprobar si el sitio ya cumple la solicitud.
  const currentVerification = await verifyCurrentState(
    instruction,
    beforeInspection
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
  let review = await reviewChanges(instruction, originalFiles, changes, uploadedImage);

  if (review.approved !== true) {
    plan = await repairChanges(
      instruction,
      originalFiles,
      changes,
      review.issues || []
    );

    changes = validateChanges(plan, originalFiles);

    if (changes.length === 0) {
      return {
        success: false,
        applied: false,
        message: "La primera corrección no produjo cambios.",
        explanation: plan.explanation || "",
        review
      };
    }

    review = await reviewChanges(instruction, originalFiles, changes, uploadedImage);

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
        { siteDir }
      );

      // Comparar el resultado con la solicitud original.
      const verification = await verifyChange(
        instruction,
        beforeInspection,
        afterInspection
      );

      lastVerification = verification;

      console.log(`Verificación ${attempt}:`, verification);

      // 5. Si la verificación aprueba, conservar los cambios.
      if (verification.approved === true) {
        return {
          success: true,
          applied: true,
          explanation: currentPlan.explanation || "Cambios aplicados y verificados.",
          completedTasks: currentPlan.completedTasks || [],
          limitations: currentPlan.limitations || [],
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

      while (repairAttempts < 2) {
  repairAttempts++;
        const repairedPlan = await repairChanges(
          instruction,
          originalFiles,
          currentChanges,
          repairIssues
        );

        const repairedChanges = validateChanges(
          repairedPlan,
          originalFiles
        );

        if (repairedChanges.length === 0) {
          repairIssues = [
            ...repairIssues,
            "La reparación no produjo cambios nuevos."
          ];
          break;
        }

        // La propuesta reparada también debe pasar
        // la revisión del código antes de aplicarse.
        const repairedReview = await reviewChanges(instruction, originalFiles, repairedChanges, uploadedImage);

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
    restoreOriginalFiles(backupPath, originalFiles, siteDir);

    return {
      success: false,
      applied: false,
      message: "El agente no logró verificar el cambio. Se restauraron los archivos originales.",
      explanation: currentPlan.explanation || "",
      backup: path.relative(ROOT_DIR, backupPath),
      verification: lastVerification,
      review: lastReview.review || "",
      modifiedFiles: currentChanges.map(change => change.file)
    };

  } catch (error) {

    // No repetir una restauración que ya se intentó.
    if (restorationAttempted) {
      throw new Error(
        `El proceso falló y la restauración no pudo completarse: ${error.message}. ` +
        `Revisa el respaldo en ${backupPath}`
      );
    }

    // Intentar recuperar el sitio si todavía no se había intentado.
    restorationAttempted = true;

    try {
      restoreOriginalFiles(backupPath, originalFiles, siteDir);
    } catch (restoreError) {
      throw new Error(
        `Error durante el proceso: ${error.message}. ` +
        `También falló la restauración: ${restoreError.message}. ` +
        `Revisa el respaldo en ${backupPath}`
      );
    }

    throw new Error(
      `${error.message}. Se restauraron los archivos originales.`
    );
  }
}



// ---------- Ramas, vista previa y aprobación ----------

const STATE_FILE = path.join(PREVIEW_DIR, "estado.json");

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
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
  return fs.existsSync(STATE_FILE)
    ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))
    : {};
}

function saveState(id, data) {
  const state = loadState();
  state[id] = { ...state[id], ...data, updatedAt: new Date().toISOString() };
  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  // Temporal + rename: si el proceso muere a mitad, estado.json queda entero.
  fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
}

function removePreview(id) {
  fs.rmSync(path.join(PREVIEW_DIR, id), { recursive: true, force: true });
  // Cada paso por separado: si uno falla, los demás igual limpian.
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

  const orphans = [...new Set([...folders, ...branchIds])]
    .filter(id => state[id]?.status !== "pending");
  orphans.forEach(removePreview);
  return orphans;
}

function assertSiteCommitted() {
  if (git(SITE_DIR, "status", "--porcelain")) {
    throw httpError(409, "El sitio tiene cambios sin commit. Haz commit en el repo del sitio antes de continuar.");
  }
}

async function changeInBranch(instruction, image) {
  // Las ramas salen del último commit: una edición sin commit no se vería en el cambio.
  assertSiteCommitted();
  // El id va en la URL que se comparte con el cliente: debe ser difícil de adivinar.
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(8).toString("hex")}`;
  const branch = `cambio/${id}`;
  const worktree = path.join(PREVIEW_DIR, id);

  fs.mkdirSync(PREVIEW_DIR, { recursive: true });
  git(SITE_DIR, "worktree", "add", "-b", branch, worktree, "HEAD");

  try {
    const result = await performChange(instruction, worktree, image);

    if (!result.applied) {
      removePreview(id);
      return result;
    }

    git(worktree, "add", "-A");
    git(
      worktree,
      "-c", "user.name=Agente",
      "-c", "user.email=agente@localhost",
      "commit", "-m", `Cambio ${id}: ${instruction.slice(0, 72)}`
    );

    saveState(id, { status: "pending", branch, instruction });

    return {
      ...result,
      status: "pending_approval",
      id,
      branch,
      previewPath: `/preview/${id}/`,
      reviewPath: `/review/${id}`
    };
  } catch (error) {
    removePreview(id);
    throw error;
  }
}

function decideChange(id, action) {
  const entry = loadState()[id];

  if (!entry) throw httpError(404, "Cambio no encontrado.");
  if (entry.status !== "pending") {
    throw httpError(409, `El cambio ya fue ${entry.status === "approved" ? "aprobado" : "rechazado"}.`);
  }

  if (action === "approve") {
    assertSiteCommitted();
    try {
      git(SITE_DIR, "merge", "--ff-only", entry.branch);
    } catch {
      throw httpError(409, "El sitio cambió desde que se creó esta rama. Recházala y vuelve a pedir el cambio.");
    }
  }

  removePreview(id);
  const status = action === "approve" ? "approved" : "rejected";
  saveState(id, { status });

  return { success: true, id, status };
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon"
};

// shortcut: rutas absolutas del sitio ("/css/x.css") no funcionan bajo /preview/<id>/; usar un puerto o subdominio por vista previa si los sitios reales las usan.
function servePreview(req, res) {
  const { pathname } = new URL(req.url, "http://localhost");
  const match = /^\/preview\/([a-z0-9-]+)(\/.*)?$/.exec(pathname);

  if (!match || loadState()[match[1]]?.status !== "pending") {
    return send(res, 404, { error: "Vista previa no encontrada." });
  }

  if (!match[2]) {
    res.writeHead(301, { Location: `/preview/${match[1]}/` });
    return res.end();
  }

  let root;
  let file;
  try {
    root = fs.realpathSync(path.join(PREVIEW_DIR, match[1]));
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
    relative.split(path.sep).some(part => part.startsWith(".")) ||
    !fs.statSync(file).isFile()
  ) {
    return send(res, 404, { error: "Archivo no encontrado." });
  }

  res.writeHead(200, {
    "Content-Type": MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    // Origen opaco: el JS que escribió el modelo no puede llamar a la API como si fuera el servidor.
    "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups"
  });
  fs.createReadStream(file).pipe(res);
}


// El tipo sale de los primeros bytes, no del nombre. Sin SVG: puede llevar scripts.
function parseImage(image) {
  if (image === undefined || image === null) return null;
  if (typeof image.base64 !== "string") {
    throw httpError(400, "image.base64 debe ser texto en base64.");
  }

  const buffer = Buffer.from(image.base64, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    throw httpError(400, `La imagen debe pesar menos de ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`);
  }

  const head = buffer.subarray(0, 12);
  const ext =
    head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? "png" :
    head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "jpg" :
    head.subarray(0, 4).toString("latin1") === "GIF8" ? "gif" :
    head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP" ? "webp" :
    null;

  if (!ext) throw httpError(400, "Solo se aceptan imágenes PNG, JPG, GIF o WEBP.");
  return { buffer, ext };
}


let changeInProgress = false;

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

function handleChange(instruction, image = null) {
  return withLock(() =>
    isGitRoot(SITE_DIR)
      ? changeInBranch(instruction, image)
      : performChange(instruction, SITE_DIR, image)
  );
}


const server = http.createServer(async (req, res) => {
  // Anti DNS rebinding: un dominio ajeno que apunte a 127.0.0.1 llega con su propio Host.
  const { port } = server.address();
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) {
    return send(res, 403, { error: "Host no permitido." });
  }

  if (req.method === "GET" && req.url === "/api/health") {
    return send(res, 200, {
      ok: true,
      model: MODEL,
      siteDirectory: SITE_DIR
    });
  }

  if (req.method === "GET" && req.url === "/api/files") {
    try {
      return send(res, 200, { files: Object.keys(readSite()) });
    } catch (error) {
      return send(res, 500, { error: error.message });
    }
  }

  // Anti-CSRF: los navegadores siempre mandan Origin en un POST; solo se acepta el propio servidor.
  if (req.method === "POST" && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
    return send(res, 403, { success: false, error: "Origen no permitido." });
  }

  if (req.method === "GET" && req.url.startsWith("/preview/")) {
    return servePreview(req, res);
  }

  if (req.method === "GET" && /^\/review\/[a-z0-9-]+$/.test(req.url)) {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      // Nadie puede incrustar la página y engañar al cliente para que pulse "Aceptar".
      "X-Frame-Options": "DENY"
    });
    return fs.createReadStream(path.join(__dirname, "review.html")).pipe(res);
  }

  const changeStatus = /^\/api\/change\/([a-z0-9-]+)$/.exec(req.url);
  if (req.method === "GET" && changeStatus) {
    const entry = loadState()[changeStatus[1]];
    if (!entry) return send(res, 404, { error: "Cambio no encontrado." });
    return send(res, 200, {
      id: changeStatus[1],
      status: entry.status,
      instruction: entry.instruction
    });
  }

  const decision = /^\/api\/change\/([a-z0-9-]+)\/(approve|reject)$/.exec(req.url);
  if (req.method === "POST" && decision) {
    try {
      return send(res, 200, await withLock(() => decideChange(decision[1], decision[2])));
    } catch (error) {
      const status = error.status || (error.code === "CHANGE_IN_PROGRESS" ? 409 : 500);
      return send(res, status, { success: false, error: error.message });
    }
  }

  if (req.method !== "POST" || req.url !== "/api/change") {
    return send(res, 404, { error: "Ruta no encontrada." });
  }

  try {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
        return send(res, 413, { error: "La solicitud es demasiado grande." });
      }
    }

    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return send(res, 400, { error: "El cuerpo debe ser JSON válido." });
    }
    if (
      typeof data?.instruction !== "string" ||
      !data.instruction.trim() ||
      data.instruction.length > 3000
    ) {
      return send(res, 400, { error: "Envía una instrucción de texto de hasta 3000 caracteres." });
    }

    const image = parseImage(data.image);
    const result = await handleChange(data.instruction.trim(), image);
    if (result.previewPath) {
      result.previewUrl = `http://${req.headers.host}${result.previewPath}`;
      result.reviewUrl = `http://${req.headers.host}${result.reviewPath}`;
    }
    return send(res, result.success ? 200 : 422, result);
  } catch (error) {
    if (error.code === "CHANGE_IN_PROGRESS") {
      return send(res, 409, {
        success: false,
        applied: false,
        code: error.code,
        error: error.message
      });
    }

    if (error.status) {
      return send(res, error.status, { success: false, applied: false, error: error.message });
    }

    console.error(error);
    return send(res, 500, {
      success: false,
      applied: false,
      error: error.message
    });
  }
});

if (require.main === module) {
  const orphans = cleanOrphanPreviews();
  if (orphans.length) console.log(`Ramas huérfanas eliminadas: ${orphans.join(", ")}`);

  server.listen(PORT, "127.0.0.1", () => {
    console.log(`Agente local V2 activo en http://127.0.0.1:${PORT}`);
    console.log(`Modelo: ${MODEL}`);
    console.log(`Sitio: ${SITE_DIR}`);
  });
}

module.exports = {
  handleChange,
  editOnlyIssues,
  cleanOrphanPreviews,
  parseImage,
  server
};
