import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { buildLaunchArguments, runWithoutShell } from "./launchArguments";

const minimumSupportedVsCode = "1.148.0";

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const withoutClipboard = args.length === 1 && args[0] === "--without-clipboard";
    if (args.length && !withoutClipboard) {
        throw new Error("Usage: npm run test:integration [-- --without-clipboard]");
    }
    if (!withoutClipboard && process.platform !== "linux") {
        throw new Error("Clipboard isolation unavailable: the full suite requires Linux with xvfb-run, Xvfb and xauth. "
            + "Stopped before starting VS Code. Use --without-clipboard for a partial regression run.");
    }
    if (withoutClipboard) {
        console.log("Partial regression run: real clipboard checks are disabled before launching VS Code.");
    } else {
        // Fail before downloading or starting VS Code if a fresh, authenticated X display cannot start.
        try {
            await runWithoutShell("xvfb-run", ["--auto-servernum", "true"], process.env);
        } catch (error) {
            throw new Error("Clipboard isolation unavailable: could not start a private Xvfb display. Stopped before starting VS Code.", { cause: error });
        }
    }
    // Tests run from out/tests/integration, so the repository root is three levels up.
    const repositoryRoot = resolve(__dirname, "..", "..", "..");
    // VS Code cannot start from an install path containing "%", so the cache can be moved elsewhere.
    const executable = await downloadAndUnzipVSCode({
        version: minimumSupportedVsCode,
        cachePath: process.env.CSHARP_FILE_STRUCTURE_VSCODE_CACHE,
    });
    await runProfile(executable, repositoryRoot, false, !withoutClipboard);
    await runProfile(executable, repositoryRoot, true, !withoutClipboard);
}

async function runProfile(executable: string, repositoryRoot: string, restricted: boolean, isolateClipboard: boolean): Promise<void> {
    const profileRoot = mkdtempSync(join(tmpdir(), "csharp-file-structure-it-"));
    try {
        const userData = join(profileRoot, "user-data");
        const workspace = join(profileRoot, "workspace");
        const driver = join(profileRoot, "driver");
        mkdirSync(workspace);
        mkdirSync(driver);
        // The extension test host refuses real modal dialogs. A separate development extension
        // drives the same suite in a regular extension host and leaves the product untouched.
        writeFileSync(join(driver, "package.json"), JSON.stringify({
            name: "cfs-integration-driver", publisher: "knworks-test", version: "0.0.1", private: true,
            engines: { vscode: minimumSupportedVsCode }, main: "./driver.js", activationEvents: ["onStartupFinished"],
            capabilities: { untrustedWorkspaces: { supported: true } },
        }));
        writeFileSync(join(driver, "driver.js"), `
            const vscode = require("vscode");
            exports.activate = async () => {
                try {
                    await require(process.env.CSHARP_FILE_STRUCTURE_DRIVER).run();
                } catch (error) {
                    require("node:fs").writeFileSync(process.env.CSHARP_FILE_STRUCTURE_DRIVER_ERROR,
                        error instanceof Error ? error.stack ?? error.message : String(error));
                    console.error(error);
                } finally {
                    await vscode.commands.executeCommand("workbench.action.quit");
                }
            };
        `);
        mkdirSync(join(userData, "User"), { recursive: true });
        writeFileSync(join(userData, "User", "settings.json"), JSON.stringify({
            "telemetry.telemetryLevel": "off",
            "update.mode": "none",
            "extensions.autoCheckUpdates": false,
            "extensions.autoUpdate": false,
            "window.dialogStyle": "custom",
            "files.simpleDialog.enable": true,
            "security.workspace.trust.startupPrompt": "never",
            "security.workspace.trust.banner": "never",
        }));

        const resultFile = join(profileRoot, "suite-result.txt");
        const portFile = join(profileRoot, "cdp-port.txt");
        const errorFile = join(profileRoot, "suite-error.txt");
        const startupOutput = { stdout: "", stderr: "" };
        let endpointReported = false;
        const environment = { ...process.env };
        if (isolateClipboard) {
            // xvfb-run provides its own DISPLAY and XAUTHORITY. Disconnect from the user's Wayland
            // compositor and desktop session so clipboard traffic stays on the new X server.
            for (const name of ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "WAYLAND_SOCKET",
                "ELECTRON_OZONE_PLATFORM_HINT", "DBUS_SESSION_BUS_ADDRESS"]) {
                delete environment[name];
            }
            const runtime = join(profileRoot, "runtime");
            mkdirSync(runtime, { mode: 0o700 });
            environment.XDG_RUNTIME_DIR = runtime;
        }
        await runWithoutShell(
            isolateClipboard ? "xvfb-run" : executable,
            [...(isolateClipboard ? ["--auto-servernum", `--error-file=${join(profileRoot, "xvfb.log")}`, executable, "--ozone-platform=x11"] : []),
                ...buildLaunchArguments({
                extensionDevelopmentPath: repositoryRoot,
                extensionTestsPath: join(__dirname, "suite", "index"),
                userDataDir: userData,
                extensionsDir: join(profileRoot, "extensions"),
            }).filter(argument => !argument.startsWith("--extensionTestsPath=")
                && (!restricted || argument !== "--disable-workspace-trust")),
            `--shared-data-dir=${join(profileRoot, "shared-data")}`, "--use-inmemory-secretstorage",
            `--extensionDevelopmentPath=${driver}`, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", workspace],
            {
                ...environment,
                CSHARP_FILE_STRUCTURE_EXPECTED_ROOT: repositoryRoot,
                CSHARP_FILE_STRUCTURE_RESULT_FILE: resultFile,
                CSHARP_FILE_STRUCTURE_CDP_PORT_FILE: portFile,
                CSHARP_FILE_STRUCTURE_PROFILE_ROOT: profileRoot,
                CSHARP_FILE_STRUCTURE_TEST_SETTINGS: join(userData, "User", "settings.json"),
                CSHARP_FILE_STRUCTURE_TEST_RESTRICTED: restricted ? "yes" : "no",
                CSHARP_FILE_STRUCTURE_DRIVER: join(__dirname, "suite", "index.js"),
                CSHARP_FILE_STRUCTURE_DRIVER_ERROR: errorFile,
                CSHARP_FILE_STRUCTURE_TEST_NODE: process.execPath,
                CSHARP_FILE_STRUCTURE_TEST_CLIPBOARD: isolateClipboard ? "private-x11" : "disabled",
            },
            (chunk, stream) => {
                if (endpointReported) {
                    return;
                }
                const output = startupOutput[stream] + chunk;
                const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(output)?.[1];
                startupOutput[stream] = output.slice(-8192);
                if (port) {
                    endpointReported = true;
                    writeFileSync(portFile, port);
                }
            },
        );
        if (existsSync(errorFile)) {
            throw new Error(readFileSync(errorFile, "utf8"));
        }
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
        await assertCdpClosed(Number(readFileSync(portFile, "utf8")));
        console.log(`Integration suite marker, extension checkout, isolated profile logs and CDP shutdown verified (${profileRoot}, ${restricted ? "restricted" : "trusted"}).`);
    } finally {
        const evidenceRoot = process.env.CSHARP_FILE_STRUCTURE_TEST_EVIDENCE;
        if (evidenceRoot) {
            const evidenceDirectory = join(evidenceRoot, restricted ? "restricted" : "trusted");
            mkdirSync(evidenceDirectory, { recursive: true });
            for (const [from, to] of [["user-data/logs", "profile-logs"], ["suite-result.txt", "suite-result.txt"],
                ["cdp-port.txt", "cdp-port.txt"], ["export-checks.txt", "export-checks.txt"], ["xvfb.log", "xvfb.log"]] as const) {
                if (existsSync(join(profileRoot, from))) {
                    cpSync(join(profileRoot, from), join(evidenceDirectory, to), { recursive: true });
                }
            }
        }
        rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}

function assertCdpClosed(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port, timeout: 3_000 });
        socket.once("connect", () => {
            socket.destroy();
            reject(new Error("The integration CDP endpoint still accepts connections after exit."));
        });
        socket.once("timeout", () => {
            socket.destroy();
            reject(new Error("Unable to verify that the integration CDP endpoint closed."));
        });
        socket.once("error", (error: NodeJS.ErrnoException) => error.code === "ECONNREFUSED" ? resolve() : reject(error));
    });
}

main().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
