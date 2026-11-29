import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../../src/extension";
import { extensionId, showStructureCommandId, structureViewId } from "../../../src/identifiers";

const viewResolutionTimeoutMs = 30_000;

/** Entry point called by VS Code inside the isolated Extension Host. */
export async function run(): Promise<void> {
    assert.ok(vscode.version.startsWith("1.148."), `unexpected VS Code ${vscode.version}`);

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

    // VS Code can exit 0 without running the suite, so the launcher requires this marker.
    const resultFile = process.env.CSHARP_FILE_STRUCTURE_RESULT_FILE;
    assert.ok(resultFile, "CSHARP_FILE_STRUCTURE_RESULT_FILE is not set");
    writeFileSync(resultFile, extension.extensionPath);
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
