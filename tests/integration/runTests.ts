import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { machine, release, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { buildLaunchArguments, macVsCodeExecutable, runWithoutShell } from "./launchArguments";

const minimumSupportedVsCode = "1.148.0";

async function main(): Promise<void> {
    const args = process.argv.slice(2);
    const packaged = args.length === 3 && args[0] === "--vsix"
        ? { target: args[1]!, path: resolve(args[2]!) } : undefined;
    const performance = args.length === 1 && args[0] === "--performance";
    const withoutClipboard = args.length === 1 && args[0] === "--without-clipboard";
    if (args.length && !withoutClipboard && !packaged && !performance) {
        throw new Error("Usage: runTests [--without-clipboard | --vsix <target> <file> | --performance]");
    }
    const armOs = /aarch64|arm64/i.test(machine());
    if (packaged && (packaged.target !== `${process.platform}-${process.arch}` || /microsoft|wsl/i.test(release())
        || armOs !== (process.arch === "arm64") || process.env.PROCESSOR_ARCHITEW6432
        || (process.platform === "darwin" && execFileSync("/usr/sbin/sysctl", ["-in", "sysctl.proc_translated"],
            { encoding: "utf8" }).trim() === "1")
        || (process.env.RUNNER_ARCH && process.env.RUNNER_ARCH.toLowerCase() !== process.arch))) {
        throw new Error("Installed VSIX verification requires matching native OS and CPU.");
    }
    if (performance && (process.platform !== "win32" || process.arch !== "x64")) {
        throw new Error("G5 performance requires Windows x64.");
    }
    const isolateClipboard = !withoutClipboard && !packaged && !performance;
    if (isolateClipboard && process.platform !== "linux") {
        throw new Error("Clipboard isolation unavailable: the full suite requires Linux with xvfb-run, Xvfb and xauth. "
            + "Stopped before starting VS Code. Use --without-clipboard for a partial regression run.");
    }
    if (withoutClipboard) {
        console.log("Partial regression run: real clipboard checks are disabled before launching VS Code.");
    } else if (isolateClipboard) {
        // Fail before downloading or starting VS Code if a fresh, authenticated X display cannot start.
        try {
            await runWithoutShell("xvfb-run", ["--auto-servernum", "true"], process.env);
        } catch (error) {
            throw new Error("Clipboard isolation unavailable: could not start a private Xvfb display. Stopped before starting VS Code.", { cause: error });
        }
    }
    // Tests run from out/tests/integration, so the repository root is three levels up.
    const repositoryRoot = resolve(__dirname, "..", "..", "..");
    if (performance) {
        await runWithoutShell(process.execPath, ["--test",
            "--test-name-pattern=G[35]-A: (wait three seconds|document, depth, node|selection and XSD)",
            join(__dirname, "../unit/analyzerClient.test.js"), join(__dirname, "../unit/sourceAnalysis.test.js")], process.env);
    }
    // VS Code cannot start from an install path containing "%", so the cache can be moved elsewhere.
    const downloadHint = await downloadAndUnzipVSCode({
        version: minimumSupportedVsCode,
        cachePath: process.env.CSHARP_FILE_STRUCTURE_VSCODE_CACHE,
    });
    const executable = process.platform === "darwin" ? macVsCodeExecutable(downloadHint) : downloadHint;
    console.log(`VS Code ${minimumSupportedVsCode} executable: ${executable}`);
    await runProfile(executable, repositoryRoot, false, isolateClipboard, packaged?.path, performance);
    if (!packaged && !performance) {
        await runProfile(executable, repositoryRoot, true, isolateClipboard);
    }
}

async function runProfile(executable: string, repositoryRoot: string, restricted: boolean, isolateClipboard: boolean,
    vsix?: string, performance = false): Promise<void> {
    // VS Code places its main IPC socket below user-data. macOS per-user TMPDIR can exceed sockaddr_un's size.
    const temp = process.platform === "darwin" ? realpathSync.native("/tmp") : tmpdir();
    const profileRoot = mkdtempSync(join(temp, "csharp-file-structure-it-"));
    try {
        const userData = join(profileRoot, "user-data");
        const workspace = join(profileRoot, "workspace");
        const driver = join(profileRoot, "driver");
        const extensionsDir = join(profileRoot, "extensions");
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
        const sha = execFileSync("git", ["rev-parse", "HEAD"],
            { cwd: repositoryRoot, encoding: "utf8", windowsHide: true }).trim();
        if (environment.MVP_VERIFICATION_SHA && environment.MVP_VERIFICATION_SHA !== sha) {
            throw new Error(`Checkout SHA ${sha} does not match verification SHA ${environment.MVP_VERIFICATION_SHA}.`);
        }
        environment.CSHARP_FILE_STRUCTURE_SHA = sha;
        if (performance) {
            environment.CSHARP_FILE_STRUCTURE_DOTNET_SDK = execFileSync("dotnet", ["--version"],
                { cwd: repositoryRoot, encoding: "utf8", windowsHide: true }).trim();
        }
        let expectedRoot = repositoryRoot;
        if (vsix) {
            // The downloaded Electron CLI accepts the isolated paths as separate arguments.
            const directory = dirname(executable);
            const cli = [join(directory, "../Resources/app/out/cli.js"), join(directory, "resources/app/out/cli.js"),
                ...readdirSync(directory, { withFileTypes: true }).filter(entry => /^[a-f\d]{10}$/i.test(entry.name) && entry.isDirectory())
                    .map(entry => join(directory, entry.name, "resources/app/out/cli.js"))].find(existsSync);
            if (!cli) {
                throw new Error("The pinned VS Code CLI entry point was not found.");
            }
            await runWithoutShell(executable, [cli, `--user-data-dir=${userData}`, `--extensions-dir=${extensionsDir}`,
                "--install-extension", vsix, "--force"], { ...environment, ELECTRON_RUN_AS_NODE: "1" });
            const installed = readdirSync(extensionsDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
            if (installed.length !== 1 || !installed[0]?.name.startsWith("knworks.csharp-file-structure-")) {
                throw new Error("Expected only C# File Structure in the isolated extensions directory.");
            }
            expectedRoot = join(extensionsDir, installed[0].name);
            environment.CSHARP_FILE_STRUCTURE_VSIX_SHA256 = createHash("sha256").update(readFileSync(vsix)).digest("hex");
            environment.CSHARP_FILE_STRUCTURE_VSIX_FILE = basename(vsix);
        }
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
                extensionsDir,
            }).filter(argument => !argument.startsWith("--extensionTestsPath=")
                && (!vsix || (!argument.startsWith("--extensionDevelopmentPath=") && argument !== "--disable-extensions"))
                && (!restricted || argument !== "--disable-workspace-trust")),
            `--shared-data-dir=${join(profileRoot, "shared-data")}`, "--use-inmemory-secretstorage",
            `--extensionDevelopmentPath=${driver}`, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", workspace],
            {
                ...environment,
                CSHARP_FILE_STRUCTURE_EXPECTED_ROOT: expectedRoot,
                CSHARP_FILE_STRUCTURE_RESULT_FILE: resultFile,
                CSHARP_FILE_STRUCTURE_CDP_PORT_FILE: portFile,
                CSHARP_FILE_STRUCTURE_PROFILE_ROOT: profileRoot,
                CSHARP_FILE_STRUCTURE_TEST_SETTINGS: join(userData, "User", "settings.json"),
                CSHARP_FILE_STRUCTURE_TEST_RESTRICTED: restricted ? "yes" : "no",
                CSHARP_FILE_STRUCTURE_DRIVER: vsix ? join(__dirname, "suite", "installed.js")
                    : performance ? join(__dirname, "../performance/measure.js") : join(__dirname, "suite", "index.js"),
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
        if (readFileSync(resultFile, "utf8").toLowerCase() !== expectedRoot.toLowerCase()) {
            throw new Error("The completed integration suite used a different extension installation.");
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
            const evidenceDirectory = join(evidenceRoot, vsix ? "installed" : performance ? "performance" : restricted ? "restricted" : "trusted");
            mkdirSync(evidenceDirectory, { recursive: true });
            for (const [from, to] of [["user-data/logs", "profile-logs"], ["suite-result.txt", "suite-result.txt"],
                ["cdp-port.txt", "cdp-port.txt"], ["export-checks.txt", "export-checks.txt"], ["xvfb.log", "xvfb.log"],
                ["suite-error.txt", "suite-error.txt"], ["performance.json", "performance.json"],
                ["installed.json", "installed.json"], ["g3-f.json", "g3-f.json"]] as const) {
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
