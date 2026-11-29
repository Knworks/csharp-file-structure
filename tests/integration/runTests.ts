import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { buildLaunchArguments, runWithoutShell } from "./launchArguments";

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

        // VS Code cannot start from an install path containing "%", so the cache can be moved elsewhere.
        const executable = await downloadAndUnzipVSCode({
            version: minimumSupportedVsCode,
            cachePath: process.env.CSHARP_FILE_STRUCTURE_VSCODE_CACHE,
        });
        const resultFile = join(profileRoot, "suite-result.txt");
        const portFile = join(profileRoot, "cdp-port.txt");
        let startupOutput = "";
        let endpointReported = false;
        await runWithoutShell(
            executable,
            [...buildLaunchArguments({
                extensionDevelopmentPath: repositoryRoot,
                extensionTestsPath: join(__dirname, "suite", "index"),
                userDataDir: userData,
                extensionsDir: join(profileRoot, "extensions"),
            }), "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"],
            {
                ...process.env,
                CSHARP_FILE_STRUCTURE_EXPECTED_ROOT: repositoryRoot,
                CSHARP_FILE_STRUCTURE_RESULT_FILE: resultFile,
                CSHARP_FILE_STRUCTURE_CDP_PORT_FILE: portFile,
                CSHARP_FILE_STRUCTURE_PROFILE_ROOT: profileRoot,
                CSHARP_FILE_STRUCTURE_TEST_SETTINGS: join(userData, "User", "settings.json"),
            },
            chunk => {
                if (endpointReported) {
                    return;
                }
                startupOutput = (startupOutput + chunk).slice(-8192);
                const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(startupOutput)?.[1];
                if (port) {
                    endpointReported = true;
                    writeFileSync(portFile, port);
                }
            },
        );
        if (!existsSync(resultFile)) {
            throw new Error("VS Code exited with 0 but the integration suite did not complete.");
        }
        if (readFileSync(resultFile, "utf8").toLowerCase() !== repositoryRoot.toLowerCase()) {
            throw new Error("The completed integration suite used a different checkout.");
        }
        // VS Code writes its logs below the profile it was given, so this shows the isolated path was used as one argument.
        if (!existsSync(join(userData, "logs")) || readdirSync(join(userData, "logs")).length === 0) {
            throw new Error(`VS Code did not use the isolated profile at ${userData}`);
        }
        if (!endpointReported) {
            throw new Error("The integration run never established a loopback CDP endpoint.");
        }
        console.log(`Integration suite marker, extension checkout and isolated profile logs verified (${profileRoot}).`);
    } finally {
        rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
