import assert from "node:assert/strict";
import { accessSync, constants, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../../src/extension";
import { extensionId, showStructureCommandId } from "../../../src/identifiers";
import { waitForAnalysis } from "./index";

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
    const document = await vscode.workspace.openTextDocument({
        language: "csharp", content: "class InstalledAnalyzer { void NativeMethod() {} }",
    });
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
    const analysis = await waitForAnalysis(api, document.uri.toString(), document.version);
    assert.equal(api.hasResolvedStructureView, true);
    assert.equal(analysis.roots[0]?.name, "InstalledAnalyzer");

    writeFileSync(join(profile, "installed.json"), JSON.stringify({
        status: "pass", id: extension.id, extensionVersion: extension.packageJSON.version, vscode: vscode.version,
        os: process.platform, cpu: process.arch, executable, hello: "pass", analyze: "pass", view: "pass",
        sha: process.env.CSHARP_FILE_STRUCTURE_SHA, vsixSha256: process.env.CSHARP_FILE_STRUCTURE_VSIX_SHA256,
        runtime: JSON.parse(readFileSync(join(expectedRoot, "bin/analyzer/StructureAnalyzer.runtimeconfig.json"), "utf8"))
            .runtimeOptions.includedFrameworks,
        externalDotnetPath: "removed", externalCsharpExtension: "absent",
    }, null, 2));
    writeFileSync(result, extension.extensionPath);
}
