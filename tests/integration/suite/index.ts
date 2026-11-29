import assert from "node:assert/strict";
import * as vscode from "vscode";
import { extensionId, showStructureCommandId, structureViewId } from "../../../src/identifiers";

/** Entry point called by VS Code inside the isolated Extension Host. */
export async function run(): Promise<void> {
    assert.ok(vscode.version.startsWith("1.148."), `unexpected VS Code ${vscode.version}`);

    const extension = vscode.extensions.getExtension(extensionId);
    assert.ok(extension, `extension ${extensionId} is not loaded`);

    const contributes = extension.packageJSON.contributes as {
        views: Record<string, { id: string; type: string }[]>;
    };
    const views = Object.values(contributes.views).flat();
    assert.ok(views.some((view) => view.id === structureViewId && view.type === "webview"));

    await extension.activate();
    assert.equal(extension.isActive, true);

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes(showStructureCommandId));
    assert.ok(commands.includes(`${structureViewId}.focus`));

    await vscode.commands.executeCommand(showStructureCommandId);
}
