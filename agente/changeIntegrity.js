
function verifyFileIntegrity(originalFiles, proposedChanges, actualFiles) {
    if (
        !originalFiles ||
        !proposedChanges ||
        !actualFiles ||
        !Array.isArray(proposedChanges)
    ) {
        throw new Error("Datos inválidos para verificar la integridad.");
    }

    const expectedFiles = { ...originalFiles };
    const allowedFiles = new Set();

    // Construir el estado esperado después de aplicar los cambios.
    for (const change of proposedChanges) {
        if (
            !change ||
            typeof change.file !== "string" ||
            typeof change.content !== "string"
        ) {
            throw new Error("Propuesta de cambios inválida.");
        }

        if (!Object.hasOwn(originalFiles, change.file)) {
            throw new Error(
                `Archivo no autorizado: ${change.file}`
            );
        }

        if (allowedFiles.has(change.file)) {
            throw new Error(
                `Archivo duplicado: ${change.file}`
            );
        }

        allowedFiles.add(change.file);
        expectedFiles[change.file] = change.content;
    }

    const originalNames = Object.keys(originalFiles);
    const actualNames = Object.keys(actualFiles);
    const expectedNames = Object.keys(expectedFiles);

    const missingFiles = originalNames.filter(
        file => !Object.hasOwn(actualFiles, file)
    );

    const unexpectedFiles = actualNames.filter(
        file => !Object.hasOwn(originalFiles, file)
    );

    const modifiedFiles = originalNames.filter(
        file =>
            Object.hasOwn(actualFiles, file) &&
            actualFiles[file] !== originalFiles[file]
    );

    const unexpectedModifiedFiles = modifiedFiles.filter(
        file => !allowedFiles.has(file)
    );

    const proposalMismatches = expectedNames.filter(
        file =>
            !Object.hasOwn(actualFiles, file) ||
            actualFiles[file] !== expectedFiles[file]
    );

    const issues = [];

    if (missingFiles.length > 0) {
        issues.push(
            `Desaparecieron archivos originales: ${missingFiles.join(", ")}`
        );
    }

    if (unexpectedFiles.length > 0) {
        issues.push(
            `Aparecieron archivos no autorizados: ${unexpectedFiles.join(", ")}`
        );
    }

    if (unexpectedModifiedFiles.length > 0) {
        issues.push(
            `Se modificaron archivos no autorizados: ${unexpectedModifiedFiles.join(", ")}`
        );
    }

    if (proposalMismatches.length > 0) {
        issues.push(
            `El contenido real no coincide con la propuesta: ${proposalMismatches.join(", ")}`
        );
    }

    return {
        approved: issues.length === 0,
        issues,
        modifiedFiles,
        allowedFiles: [...allowedFiles],
        missingFiles,
        unexpectedFiles,
        unexpectedModifiedFiles,
        proposalMismatches
    };
}

module.exports = {
    verifyFileIntegrity
};
