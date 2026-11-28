import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runTests } from "@vscode/test-electron";

const [executableArg, cliArg, vsixArg] = process.argv.slice(2);
if (!executableArg || !cliArg || !vsixArg) {
    throw new Error("Usage: node run-host.mjs <Code executable> <cli.js> <VSIX file>");
}

const executable = resolve(executableArg);
const cli = resolve(cliArg);
const vsix = resolve(vsixArg);
const root = mkdtempSync(join(tmpdir(), "csharp-file-structure-host-"));
try {
    const userData = join(root, "user-data");
    const extensions = join(root, "extensions");
    const launchArgs = [
        "--user-data-dir", userData, "--extensions-dir", extensions,
        "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust",
    ];
    mkdirSync(join(userData, "User"), { recursive: true });
    writeFileSync(join(userData, "User/settings.json"), JSON.stringify({
        "telemetry.telemetryLevel": "off", "update.mode": "none",
        "extensions.autoCheckUpdates": false, "extensions.autoUpdate": false,
    }));

    const installed = spawnSync(executable, [cli, ...launchArgs, "--install-extension", vsix], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "inherit",
        windowsHide: true,
        timeout: 60000,
    });
    if (installed.error || installed.status !== 0) {
        throw installed.error ?? new Error(`VSIX install exited with ${installed.status}`);
    }

    const driver = join(root, "test-driver");
    const marker = join(root, "host-result.json");
    mkdirSync(driver);
    writeFileSync(join(driver, "package.json"), JSON.stringify({
        name: "poc-test-driver", publisher: "local", version: "0.0.1", engines: { vscode: "^1.148.0" },
    }));
    const hostTest = join(driver, "host-test.js");
    copyFileSync(fileURLToPath(new URL("./dist/host-test.js", import.meta.url)), hostTest);
    await runTests({
        vscodeExecutablePath: executable,
        extensionDevelopmentPath: driver,
        extensionTestsPath: hostTest,
        extensionTestsEnv: {
            POC_VSCODE_MARKER: marker,
            DOTNET_ROOT: join(root, "no-shared-dotnet"),
            DOTNET_ROOT_X64: join(root, "no-shared-dotnet"),
        },
        launchArgs: [...launchArgs, "--disable-gpu"],
    });
    console.log(readFileSync(marker, "utf8"));
} finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
