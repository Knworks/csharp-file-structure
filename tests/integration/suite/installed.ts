import assert from "node:assert/strict";
import { accessSync, constants, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../../src/extension";
import { extensionId, showStructureCommandId } from "../../../src/identifiers";
import { waitForAnalysis } from "./index";
import { connectToWorkbench, findStructureView, focusSourceEditor } from "./viewProbe";

const before = "class InstalledAnalyzer {\n    void NativeMethod() {}\n    void NextMethod() {}\n}\n";
const after = "class InstalledAnalyzer {\n    void NativeMethod() {}\n    #region Installed\n    void NextMethod() {}\n    #endregion\n}\n";

/** Exercises the installed extension and the bundled analyzer with a sterile .NET environment. */
export async function run(): Promise<void> {
    assert.equal(vscode.version, "1.148.0");
    const extension = vscode.extensions.getExtension<ExtensionApi>(extensionId);
    const expectedRoot = process.env.CSHARP_FILE_STRUCTURE_EXPECTED_ROOT;
    const profile = process.env.CSHARP_FILE_STRUCTURE_PROFILE_ROOT;
    const result = process.env.CSHARP_FILE_STRUCTURE_RESULT_FILE;
    assert.ok(extension && expectedRoot && profile && result);
    assert.equal(extension.extensionPath.toLowerCase(), expectedRoot.toLowerCase());
    assert.ok(vscode.extensions.all.every(candidate => !/^ms-dotnettools\./i.test(candidate.id)));

    for (const name of Object.keys(process.env)) {
        if (/^(path$|dotnet|msbuild|corehost|coreclr)/i.test(name)) {
            delete process.env[name];
        }
    }
    const { AnalyzerClient, analyzerExecutable } = require(join(expectedRoot, "dist/host/services/analyzerClient.js")) as
        typeof import("../../../src/services/analyzerClient");
    const executable = analyzerExecutable(extension.extensionPath);
    accessSync(executable, constants.X_OK);
    const sourcePath = join(profile, "workspace", "Installed.cs");
    writeFileSync(sourcePath, before);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
    const client = new AnalyzerClient(executable);
    try {
        // The product client must complete the hello round trip before sending analyze.
        const analysis = await client.analyze({
            uri: document.uri.toString(), version: document.version, language: "csharp", eol: "lf", text: document.getText(),
        });
        assert.equal(analysis.status, "ok");
        assert.equal(analysis.roots[0]?.children[0]?.name, "NativeMethod");
    } finally {
        await client.shutdown();
    }
    const api = await extension.activate();
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand(showStructureCommandId);
    const analyze = async (stage: string, minimumVersion: number) =>
        waitForAnalysis(api, document.uri.toString(), minimumVersion).catch((error: unknown) => {
            throw new Error(`${stage}: expected analysis for version ${minimumVersion}, editor version ${document.version}, `
                + `analysis state ${api.documentAnalysis.state.kind}`, { cause: error });
        });
    const analysis = await analyze("Initial installed analysis", document.version);
    assert.equal(api.hasResolvedStructureView, true);
    assert.equal(analysis.roots[0]?.name, "InstalledAnalyzer");
    assert.equal(document.getText(), before);

    const browser = await connectToWorkbench();
    try {
        const [page, frame] = await findStructureView(browser);
        const first = frame.getByRole("treeitem", { name: "Method NativeMethod() void", exact: true });
        await first.click({ timeout: 10_000 });
        const initialVersion = document.version;
        await frame.getByRole("button", { name: "Next Item", exact: true }).press("Enter");
        await frame.getByRole("treeitem", { name: "Method NextMethod() void", exact: true, selected: true }).waitFor();
        assert.equal(document.version, initialVersion);
        assert.equal(document.getText(), before);
        await frame.getByRole("button", { name: "Wrap in Region", exact: true }).press("Enter");
        const name = page.locator(".quick-input-widget input");
        await name.fill("Installed");
        await name.press("Enter");
        const applied = await analyze("Installed Region creation", initialVersion + 1);
        assert.equal(document.getText(), after);
        assert.deepEqual(applied.roots[0]?.children.map(node => node.name), ["NativeMethod", "Installed"]);
        const appliedVersion = document.version;
        await focusSourceEditor(page);
        await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
        const restored = await analyze("Installed Undo", appliedVersion + 1);
        assert.equal(document.getText(), before);
        assert.deepEqual(restored.roots[0]?.children.map(node => node.name), ["NativeMethod", "NextMethod"]);
    } finally {
        await browser.close();
    }

    writeFileSync(join(profile, "installed.json"), JSON.stringify({
        status: "pass", id: extension.id, extensionVersion: extension.packageJSON.version, vscode: vscode.version,
        os: process.platform, cpu: process.arch, executable, hello: "pass", analyze: "pass", view: "pass",
        edit: "pass", undo: "pass", sha: process.env.CSHARP_FILE_STRUCTURE_SHA,
        vsixSha256: process.env.CSHARP_FILE_STRUCTURE_VSIX_SHA256, vsixFile: process.env.CSHARP_FILE_STRUCTURE_VSIX_FILE,
        runtime: JSON.parse(readFileSync(join(expectedRoot, "bin/analyzer/StructureAnalyzer.runtimeconfig.json"), "utf8"))
            .runtimeOptions.includedFrameworks,
        externalDotnetPath: "removed", externalCsharpExtension: "absent",
    }, null, 2));
    writeFileSync(result, extension.extensionPath);
}
