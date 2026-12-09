const fs = require("node:fs");
const path = require("node:path");

const MANAGED_EXTENSIONS = new Set([
  ".html",
  ".css",
  ".js"
]);

const PRESERVED_DIRECTORIES = new Set([
  "assets",
  "node_modules",
  "dist",
  "build",
  ".git"
]);

function resolveInside(root, relative) {
  if (
    typeof relative !== "string" ||
    !relative ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Ruta relativa no válida: ${relative}`);
  }

  const resolvedRoot = path.resolve(root);
  const resolvedFile = path.resolve(resolvedRoot, relative);
  const relation = path.relative(resolvedRoot, resolvedFile);

  if (
    relation === ".." ||
    relation.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relation)
  ) {
    throw new Error(`Ruta fuera del directorio permitido: ${relative}`);
  }

  return resolvedFile;
}

function assertRegularFilePath(root, relative, description) {
  const target = resolveInside(root, relative);
  const resolvedRoot = path.resolve(root);

  let current = resolvedRoot;
  const rootStat = fs.lstatSync(current);

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${description}: el directorio raíz no es normal.`);
  }

  const relation = path.relative(resolvedRoot, target);
  const segments = relation.split(path.sep);

  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);

    const stat = fs.lstatSync(current);

    if (stat.isSymbolicLink()) {
      throw new Error(
        `${description}: se encontró un enlace simbólico en ${current}`
      );
    }

    const isLast = i === segments.length - 1;

    if (!isLast && !stat.isDirectory()) {
      throw new Error(
        `${description}: un componente de la ruta no es un directorio.`
      );
    }

    if (isLast && !stat.isFile()) {
      throw new Error(
        `${description}: el destino no es un archivo normal.`
      );
    }
  }

  return target;
}

// readSite deja fuera (y sin respaldo) lo que no es UTF-8 y el agente solo escribe UTF-8: esos archivos no son suyos, no se borran.
function isUtf8File(file) {
  const raw = fs.readFileSync(file);
  return Buffer.from(raw.toString("utf8"), "utf8").equals(raw);
}

function restoreOriginalFiles({
  backupPath,
  originalFiles,
  siteDir,
  collectSiteFiles,
  retire = true
}) {
  if (
    !backupPath ||
    !originalFiles ||
    !siteDir ||
    typeof collectSiteFiles !== "function"
  ) {
    throw new Error("Faltan parámetros para realizar la restauración.");
  }

  // 1. Validar todos los respaldos antes de tocar el sitio.
  for (const [file, content] of Object.entries(originalFiles)) {
    const backupFile = assertRegularFilePath(
      backupPath,
      file,
      `Respaldo de ${file}`
    );

    const backupContent = fs.readFileSync(backupFile, "utf8");

    if (backupContent !== content) {
      throw new Error(`El respaldo de ${file} no coincide con el original.`);
    }
  }

  // 2. Inspeccionar toda la estructura antes de limpiar.
  function inspectDirectory(dir) {
    for (const entry of fs.readdirSync(dir, {
      withFileTypes: true
    })) {

      // Igual que collectSiteFiles: los enlaces (p. ej. a una carpeta compartida) y lo oculto no son del agente.
      if (entry.name.startsWith(".")) continue;

      const absolute = path.join(dir, entry.name);
      const stat = fs.lstatSync(absolute);

      if (stat.isSymbolicLink()) continue;

      if (stat.isDirectory()) {
        if (PRESERVED_DIRECTORIES.has(entry.name)) continue;

        inspectDirectory(absolute);
        continue;
      }

      if (!stat.isFile()) {
        throw new Error(
          `Se encontró un elemento especial inesperado: ${absolute}`
        );
      }
    }
  }

  if (fs.existsSync(siteDir)) {
    const siteStat = fs.lstatSync(siteDir);

    if (!siteStat.isDirectory() || siteStat.isSymbolicLink()) {
      throw new Error("El directorio del sitio no es un directorio normal.");
    }

    inspectDirectory(siteDir);
  }

  // Antes de tocar el sitio: los enlaces se saltan al limpiar, pero copiar a través de uno escribiría fuera.
  for (const file of Object.keys(originalFiles)) {
    let current = path.resolve(siteDir);

    for (const segment of path.relative(current, resolveInside(siteDir, file)).split(path.sep)) {
      current = path.join(current, segment);

      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`Se encontró un enlace simbólico inesperado en la ruta de ${file}.`);
      }
    }
  }

  // 3. Limpiar archivos gestionados que no pertenecen al original.
  const retiredFiles = [];
  function cleanDirectory(dir, prefix = "") {
    for (const entry of fs.readdirSync(dir, {
      withFileTypes: true
    })) {

      // Nunca se borra ni se sigue: ni un .oculto.js que el agente no editó ni el destino de un enlace.
      if (entry.name.startsWith(".")) continue;

      const absolute = path.join(dir, entry.name);
      const relative = path.posix.join(prefix, entry.name);
      const stat = fs.lstatSync(absolute);

      if (stat.isSymbolicLink()) continue;

      if (stat.isDirectory()) {
        if (PRESERVED_DIRECTORIES.has(entry.name)) continue;

        cleanDirectory(absolute, relative);

        if (fs.readdirSync(absolute).length === 0) {
          fs.rmdirSync(absolute);
        }

        continue;
      }

      if (!stat.isFile()) {
        throw new Error(
          `Se encontró un elemento especial inesperado: ${relative}`
        );
      }

      const extension = path.extname(entry.name).toLowerCase();

      const isAgentTemporary = entry.name.endsWith(".agent-tmp");

      const stray = !Object.hasOwn(originalFiles, relative) && MANAGED_EXTENSIONS.has(extension) && isUtf8File(absolute);

      if (isAgentTemporary || (stray && !retire)) {
        fs.unlinkSync(absolute);
      } else if (stray) {
        // En modo directo puede ser una página hecha a mano durante el cambio: se aparta al respaldo, no se borra.
        const retired = resolveInside(backupPath, path.posix.join(".retirados", relative));
        fs.mkdirSync(path.dirname(retired), { recursive: true });
        try {
          fs.renameSync(absolute, retired);
        } catch (error) {
          if (error.code !== "EXDEV") throw error;
          fs.copyFileSync(absolute, retired);
          fs.unlinkSync(absolute);
        }
        retiredFiles.push(relative);
      }
    }
  }

  fs.mkdirSync(siteDir, { recursive: true });
  cleanDirectory(siteDir);

  // 4. Recuperar los archivos originales.
  for (const file of Object.keys(originalFiles)) {
    const target = resolveInside(siteDir, file);
    const backupFile = resolveInside(backupPath, file);

    fs.mkdirSync(path.dirname(target), {
      recursive: true
    });

    fs.copyFileSync(backupFile, target);
  }

  // 5. Verificar el contenido recuperado.
  for (const [file, content] of Object.entries(originalFiles)) {
    const target = resolveInside(siteDir, file);

    if (!fs.existsSync(target)) {
      throw new Error(`No se recuperó el archivo ${file}.`);
    }

    const stat = fs.lstatSync(target);

    if (!stat.isFile()) {
      throw new Error(`El archivo restaurado ${file} no es normal.`);
    }

    const restoredContent = fs.readFileSync(target, "utf8");

    if (restoredContent !== content) {
      throw new Error(
        `El archivo restaurado ${file} no coincide con el original.`
      );
    }
  }

  // 6. Verificar la estructura gestionada.
  const restoredNames = collectSiteFiles(siteDir).filter(file => isUtf8File(resolveInside(siteDir, file)));
  const expectedNames = Object.keys(originalFiles).sort();

  if (
    JSON.stringify([...restoredNames].sort()) !==
    JSON.stringify(expectedNames)
  ) {
    throw new Error(
      "La estructura de archivos restaurada no coincide con la original."
    );
  }

  return {
    success: true,
    restoredFiles: expectedNames.length,
    retiredFiles
  };
}

module.exports = {
  restoreOriginalFiles
};
