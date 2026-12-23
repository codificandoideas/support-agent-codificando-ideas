const { spawnSync } = require("node:child_process");

const tests = [
  "tests/testChangeIntegrity.js",
  "tests/testForClient.js",
  "tests/testRestorationEdgeCases.js",
  "tests/testBackupIntegrity.js",
  "tests/testRestorationIsolation.js",
  "tests/testRealHandleChange.js",
  "tests/testConcurrentRequests.js",
  "tests/testRepairDifferentFile.js",
  "tests/testSearchReplace.js",
  "tests/testBranchPreview.js",
  "tests/testApproval.js",
  "tests/testChatPage.js",
  "tests/testReviewPage.js",
  "tests/testFailedRequests.js",
  "tests/testDirectMode.js",
  "tests/testEditOnly.js",
  "tests/testMaintenance.js",
  "tests/testMultiPage.js",
  "tests/testLargeSite.js",
  "tests/testServerRobustness.js",
  "tests/testPublicAccess.js",
  "tests/testClientContent.js",
  "tests/testImageChecks.js",
  "tests/testRootPaths.js",
  "tests/testSizes.js",
  "tests/testBrowserRobustness.js",
  "tests/testOllamaTimeout.js",
  "tests/testChangeTimeout.js",
  "tests/testAsyncChange.js",
  "tests/testVerifierBudget.js",
  "tests/testHttpInspection.js",
  "tests/testFindTolerance.js",
  "tests/testVerifierMultiPart.js",
  "tests/testConcepts.js",
  "tests/testTicket.js",
  "tests/testVerifierRules.js",
  "tests/testReaction.js",
  "tests/testTitleToH1.js",
  "tests/testModelLoop.js",
  "tests/testHealth.js",
  "tests/testOllamaStream.js",
  "tests/testPublish.js",
  "tests/testNotify.js",
  "tests/testLinkSafety.js",
  "tests/testEncoding.js",
  "tests/testStartupConfig.js",
  "tests/testBeforeRetry.js",
  "tests/testReviewPhase3.js",
  "tests/testFakeOllama.js",
  "tests/testSiteSync.js"
];

let passed = 0;

console.log("\n========== BATERÍA AUTOMÁTICA ==========\n");

for (const test of tests) {
  console.log(`\n========== EJECUTANDO: ${test} ==========\n`);

  const result = spawnSync(
    process.execPath,
    [test],
    {
      cwd: process.cwd(),
      stdio: "inherit"
    }
  );

  if (result.error) {
    console.error(`ERROR: ${result.error.message}`);
    process.exit(1);
  }

  if (result.status !== 0) {
    console.error(`\nPRUEBA FALLIDA: ${test}`);
    process.exit(result.status ?? 1);
  }

  passed++;
  console.log(`\nRESULTADO: PASS (${passed}/${tests.length})`);
}

console.log("\n========================================");
console.log(`RESULTADO FINAL: ${passed}/${tests.length} PRUEBAS`);
console.log("TODAS LAS PRUEBAS SUPERADAS.");
console.log("========================================\n");
