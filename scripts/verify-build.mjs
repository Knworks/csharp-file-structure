// Verifies that `npm run build` produced the output kinds required by the architecture design.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function readOutput(relativePath) {
    const path = join(root, relativePath);
    if (!existsSync(path)) {
        failures.push(`missing: ${relativePath}`);
        return "";
    }
    return readFileSync(path, "utf8");
}

const host = readOutput("dist/host/extension.js");
if (host && !(/\bObject\.defineProperty\(exports, "__esModule"/.test(host) && /\brequire\("vscode"\)/.test(host))) {
    failures.push("dist/host/extension.js is not CommonJS");
}

const webview = readOutput("dist/webview/main.js");
if (webview && !/^export \{\};?\s*$/m.test(webview)) {
    failures.push("dist/webview/main.js is not an ES module");
}
if (/\brequire\(|\bexports\./.test(webview)) {
    failures.push("dist/webview/main.js contains CommonJS constructs");
}
for (const file of ["styles.css", "codicon.css", "codicon.ttf", "codicon-LICENSE.txt", "codicon-LICENSE-CODE.txt"]) {
    if (!existsSync(join(root, "dist", "webview", file))) {
        failures.push(`missing: dist/webview/${file}`);
    }
}

for (const file of ["StructureAnalyzer.dll", "StructureAnalyzer.runtimeconfig.json", "Microsoft.CodeAnalysis.CSharp.dll"]) {
    readOutput(join("bin", "analyzer", file));
}
if (!existsSync(join(root, "analyzer", "StructureAnalyzer", "obj", "Release"))) {
    failures.push("analyzer/StructureAnalyzer/obj/Release is missing; the analyzer was not built in Release");
}

const analyzerDll = join(root, "bin", "analyzer", "StructureAnalyzer.dll");
if (existsSync(analyzerDll)) {
    const run = spawnSync("dotnet", [analyzerDll], { input: "", encoding: "utf8" });
    if (run.status !== 0) {
        failures.push(`analyzer exited with ${run.status ?? run.error}`);
    }
}

if (failures.length > 0) {
    console.error(failures.map((failure) => `build verification failed: ${failure}`).join("\n"));
    process.exit(1);
}
console.log("build verification passed");
