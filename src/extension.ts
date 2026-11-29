import * as vscode from "vscode";
import { showStructureCommandId, structureViewId } from "./identifiers";
import { StructureViewProvider } from "./views/structureViewProvider";

export function activate(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(structureViewId, new StructureViewProvider(context.extensionUri)),
        vscode.commands.registerCommand(showStructureCommandId, async () => {
            await vscode.commands.executeCommand(`${structureViewId}.focus`);
        }),
    );
}

export function deactivate(): void {
}
