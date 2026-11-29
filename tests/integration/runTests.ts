import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runTests } from "@vscode/test-electron";
import { quotePathForLaunch } from "./launchArguments";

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
            extensionDevelopmentPath: quotePathForLaunch(repositoryRoot),
            extensionTestsPath: quotePathForLaunch(join(__dirname, "suite", "index")),
            extensionTestsEnv: { CSHARP_FILE_STRUCTURE_EXPECTED_ROOT: repositoryRoot },
            launchArgs: [
                `--user-data-dir=${quotePathForLaunch(userData)}`,
                `--extensions-dir=${quotePathForLaunch(join(profileRoot, "extensions"))}`,
                "--disable-extensions",
                "--disable-gpu",
                "--disable-workspace-trust",
                "--skip-welcome",
                "--skip-release-notes",
            ],
        });
        // VS Code writes its logs below the profile it was given, so this shows the isolated path was used as one argument.
        if (!existsSync(join(userData, "logs"))) {
            throw new Error(`VS Code did not use the isolated profile at ${userData}`);
        }
    } finally {
        rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
