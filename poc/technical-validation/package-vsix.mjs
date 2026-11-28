import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const poc = dirname(fileURLToPath(import.meta.url));
const [target, publishedDirectory, outputPath] = process.argv.slice(2);
if (!["win32-x64", "win32-arm64", "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64"].includes(target)
    || !publishedDirectory || !outputPath) {
    throw new Error("Usage: node package-vsix.mjs <VSIX target> <dotnet publish directory> <VSIX file>");
}
const windows = target.startsWith("win32-");
if (!windows && process.platform === "win32") {
    throw new Error("Package Unix apphosts from a Unix filesystem to preserve executable permissions");
}

const stage = mkdtempSync(join(tmpdir(), "csharp-file-structure-vsix-"));
try {
    copyFileSync(join(poc, "package.json"), join(stage, "package.json"));
    copyFileSync(join(poc, "../../LICENSE"), join(stage, "LICENSE.txt"));
    writeFileSync(join(stage, "README.md"), "# C# File Structure PoC\n\nLocal verification package.\n");
    mkdirSync(join(stage, "dist"));
    for (const file of ["extension.js", "client.js"]) {
        copyFileSync(join(poc, "dist", file), join(stage, "dist", file));
    }

    cpSync(resolve(publishedDirectory), join(stage, "analyzer"), { recursive: true });
    if (!windows) {
        chmodSync(join(stage, "analyzer", "StructureAnalyzerPoc"), 0o755);
    }

    const result = spawnSync(process.execPath, [
        join(poc, "node_modules/@vscode/vsce/vsce"),
        "package", "--target", target, "--no-dependencies", "--out", resolve(outputPath),
    ], { cwd: stage, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) {
        throw result.error ?? new Error(`vsce exited with ${result.status}`);
    }
} finally {
    rmSync(stage, { recursive: true, force: true });
}
