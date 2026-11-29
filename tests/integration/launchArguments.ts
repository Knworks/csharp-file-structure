import { spawn } from "node:child_process";

export interface VSCodeLaunchPaths {
    extensionDevelopmentPath: string;
    extensionTestsPath: string;
    userDataDir: string;
    extensionsDir: string;
}

/**
 * Builds the VS Code arguments, one array element per argument. The array is handed to the OS
 * without a shell, so no path is quoted, expanded or split, whatever characters it contains.
 */
export function buildLaunchArguments(paths: VSCodeLaunchPaths): string[] {
    return [
        `--user-data-dir=${paths.userDataDir}`,
        `--extensions-dir=${paths.extensionsDir}`,
        "--disable-extensions",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-gpu-sandbox",
        "--disable-updates",
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        `--extensionTestsPath=${paths.extensionTestsPath}`,
        `--extensionDevelopmentPath=${paths.extensionDevelopmentPath}`,
    ];
}

/**
 * Starts an executable with an argument array and no shell. `@vscode/test-electron` 2.5.2 spawns
 * with `shell: true` on Windows, where cmd.exe expands `%NAME%` even inside double quotes, so it
 * is used only to download and unpack VS Code.
 *
 * @returns The exit code; the promise rejects when the process cannot start or exits non-zero.
 */
export function runWithoutShell(executable: string, args: readonly string[], env: NodeJS.ProcessEnv,
    observeOutput?: (chunk: string, stream: "stdout" | "stderr") => void): Promise<number> {
    return new Promise<number>((resolve, reject) => {
        const output = observeOutput ? "pipe" : "inherit";
        const child = spawn(executable, args, { env, shell: false, stdio: ["inherit", output, output] });
        for (const stream of ["stdout", "stderr"] as const) {
            child[stream]?.setEncoding("utf8").on("data", (chunk: string) => {
                process[stream].write(chunk);
                observeOutput?.(chunk, stream);
            });
        }
        child.once("error", reject);
        child.once("close", (code, signal) => {
            if (code === 0) {
                resolve(0);
                return;
            }
            reject(new Error(`Process exited with ${signal ?? `code ${code}`}`));
        });
    });
}
