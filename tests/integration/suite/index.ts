import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../../src/extension";
import { extensionId, showStructureCommandId, structureViewId } from "../../../src/identifiers";
import type { AnalysisResult } from "../../../src/models/analysis";
import { observeView, verifyView } from "./viewProbe";

const viewResolutionTimeoutMs = 30_000;

/** Entry point called by VS Code inside the isolated Extension Host. */
export async function run(): Promise<void> {
    assert.equal(vscode.version, "1.148.0");

    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `extension ${extensionId} is not loaded`);
    assert.equal(
        extension.extensionPath.toLowerCase(),
        process.env.CSHARP_FILE_STRUCTURE_EXPECTED_ROOT?.toLowerCase(),
        "the extension must be loaded from the checkout under test",
    );

    const contributes = extension.packageJSON.contributes as {
        views: Record<string, { id: string; type: string }[]>;
    };
    const views = Object.values(contributes.views).flat();
    assert.ok(views.some((view) => view.id === structureViewId && view.type === "webview"));

    const api = await extension.activate() as ExtensionApi;
    const probe = observeView(extension.extensionPath);
    try {
        await verifyExtension(extension, api, probe);
    } finally {
        probe.restore();
    }
}

async function verifyExtension(extension: vscode.Extension<unknown>, api: ExtensionApi,
    probe: ReturnType<typeof observeView>): Promise<void> {
    assert.equal(extension.isActive, true);
    assert.equal(api.hasResolvedStructureView, false, "the view must not be initialized before it is shown");

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes(showStructureCommandId));
    assert.ok(commands.includes(`${structureViewId}.focus`));

    // The focus command returns before VS Code resolves the view, so observe the provider directly.
    const resolved = waitForViewResolution(api, viewResolutionTimeoutMs);
    await vscode.commands.executeCommand(showStructureCommandId);
    await resolved;
    assert.equal(api.hasResolvedStructureView, true);

    if (process.env.CSHARP_FILE_STRUCTURE_TEST_RESTRICTED !== "yes") {
        await verifyUnsavedAnalysis(api);
    }
    await verifyView(probe);

    // VS Code can exit 0 without running the suite, so the launcher requires this marker.
    const resultFile = process.env.CSHARP_FILE_STRUCTURE_RESULT_FILE;
    assert.ok(resultFile, "CSHARP_FILE_STRUCTURE_RESULT_FILE is not set");
    writeFileSync(resultFile, extension.extensionPath);
}

async function verifyUnsavedAnalysis(api: ExtensionApi): Promise<void> {
    const document = await vscode.workspace.openTextDocument({ language: "csharp", content: "class Before {}" });
    const editor = await vscode.window.showTextDocument(document);
    assert.equal(document.uri.scheme, "untitled");
    const initial = waitForAnalysis(api, document.uri.toString(), document.version);
    assert.deepEqual((await initial).roots.map(node => node.name), ["Before"]);

    const edited = waitForAnalysis(api, document.uri.toString(), document.version + 1);
    assert.equal(await editor.edit(builder => builder.replace(new vscode.Range(0, 6, 0, 12), "未保存")), true);
    const result = await edited;
    assert.equal(result.version, document.version);
    assert.deepEqual(result.roots.map(node => node.name), ["未保存"]);
    const range = result.roots[0]!.selectionRange;
    assert.equal(document.getText(new vscode.Range(document.positionAt(range.start), document.positionAt(range.end))), "未保存");
    assert.equal(document.isDirty, true);
    console.log("G1-A/G3-A: active untitled text, version and UTF-16 selection verified in VS Code");
}

export function waitForAnalysis(api: ExtensionApi, uri: string, minimumVersion: number): Promise<AnalysisResult> {
    const current = api.documentAnalysis.state;
    if (current.kind === "result" && current.result.uri === uri && current.result.version >= minimumVersion) {
        return Promise.resolve(current.result);
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            subscription.dispose();
            reject(new Error("The active document did not produce the expected analysis version."));
        }, 10_000);
        const subscription = api.onDidChangeDocumentAnalysis(state => {
            if (state.kind === "result" && state.result.uri === uri && state.result.version >= minimumVersion) {
                clearTimeout(timer);
                subscription.dispose();
                resolve(state.result);
            }
        });
    });
}

function waitForViewResolution(api: ExtensionApi, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            subscription.dispose();
            reject(new Error(`The structure view provider was not resolved within ${timeoutMs} ms.`));
        }, timeoutMs);
        const subscription = api.onDidResolveStructureView(() => {
            clearTimeout(timer);
            subscription.dispose();
            resolve();
        });
    });
}
