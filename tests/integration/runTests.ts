import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runTests } from "@vscode/test-electron";

const minimumSupportedVsCode = "1.148.0";

async function main(): Promise<void> {
    // Tests run from out/tests/integration, so the repository root is three levels up.
    const repositoryRoot = resolve(__dirname, "..", "..", "..");
    const profileRoot = mkdtempSync(join(tmpdir(), "csharp-file-structure-it-"));
    try {
        const userData = join(profileRoot, "user-data");
        mkdirSync(join(userData, "User"), { recursive: true });
        writeFileSync(join(userData, "User", "settings.json"), JSON.stringify({
            "telemetry.telemetryLevel": "off",
            "update.mode": "none",
            "extensions.autoCheckUpdates": false,
            "extensions.autoUpdate": false,
        }));

        await runTests({
            version: minimumSupportedVsCode,
            extensionDevelopmentPath: repositoryRoot,
            extensionTestsPath: join(__dirname, "suite", "index"),
            launchArgs: [
                "--user-data-dir", userData,
                "--extensions-dir", join(profileRoot, "extensions"),
                "--disable-extensions",
                "--disable-gpu",
                "--disable-workspace-trust",
                "--skip-welcome",
                "--skip-release-notes",
            ],
        });
    } finally {
        rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
