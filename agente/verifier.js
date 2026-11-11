
const { inspectSite } = require("./browser");

// Valores que esperamos encontrar en nuestra página.
const expected = {
    heading: "Prueba de verificacion V3",
    buttonText: "Ver nuestros servicios",
    heroBackground: "#000000",
    buttonBackground: "#28a745"
};

// Convierte colores HEX a formato RGB.
function normalizeColor(color) {
    if (!color) return null;

    const hex = color.replace("#", "");

    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
        const expanded = hex
            .split("")
            .map(char => char + char)
            .join("");

        const number = parseInt(expanded, 16);

        return `rgb(${(number >> 16) & 255}, ${(number >> 8) & 255}, ${number & 255})`;
    }

    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
        const number = parseInt(hex, 16);

        return `rgb(${(number >> 16) & 255}, ${(number >> 8) & 255}, ${number & 255})`;
    }

    return color;
}

// Compara los resultados esperados con los reales.
function compareResults(actual) {
    const checks = [
        {
            name: "Encabezado principal",
            expected: expected.heading,
            actual: actual.heading
        },
        {
            name: "Texto del botón",
            expected: expected.buttonText,
            actual: actual.buttonText
        },
        {
            name: "Fondo de la sección principal",
            expected: normalizeColor(expected.heroBackground),
            actual: actual.heroBackground
        },
        {
            name: "Fondo del botón",
            expected: normalizeColor(expected.buttonBackground),
            actual: actual.buttonBackground
        }
    ];

    return checks.map(check => ({
        ...check,
        passed: check.expected === check.actual
    }));
}

// Ejecuta la verificación.
async function verifySite() {
    console.log("\nIniciando verificación V3...\n");

    const inspection = await inspectSite("after");

    const checks = compareResults(inspection.pageInfo);

    const errorsFound = inspection.browserErrors.length;

    const passed = checks.filter(check => check.passed).length;
    const failed = checks.length - passed;

    const report = {
        success: inspection.success && failed === 0 && errorsFound === 0,
        totalChecks: checks.length,
        passed,
        failed,
        browserErrors: inspection.browserErrors,
        screenshot: inspection.screenshot,
        checks
    };

    console.log("\n========== REPORTE V3 ==========\n");

    for (const check of checks) {
        console.log(
            `${check.passed ? "[OK]" : "[ERROR]"} ${check.name}`
        );

        console.log(`  Esperado: ${check.expected}`);
        console.log(`  Obtenido: ${check.actual}\n`);
    }

    console.log("================================");
    console.log(`Comprobaciones: ${passed}/${checks.length}`);
    console.log(`Fallidas: ${failed}`);
    console.log(`Errores del navegador: ${errorsFound}`);
    console.log(`Resultado: ${report.success ? "APROBADO" : "RECHAZADO"}`);
    console.log("================================\n");

    console.log(JSON.stringify(report, null, 2));

return report;

}

module.exports = { verifySite };

if (require.main === module) {
    verifySite()
        .then(report => {
            if (!report.success) {
                process.exitCode = 1;
            }
        })
        .catch(error => {
            console.error("Error en el verificador:", error);
            process.exitCode = 1;
        });
}
