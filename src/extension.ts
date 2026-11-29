import * as vscode from "vscode";
import { showStructureCommandId, structureViewId } from "./identifiers";
import { StructureViewProvider } from "./views/structureViewProvider";

/** Observation points that integration tests use to confirm the Host wiring. */
export interface ExtensionApi {
    readonly onDidResolveStructureView: vscode.Event<void>;
    readonly hasResolvedStructureView: boolean;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
    const provider = new StructureViewProvider(context.extensionUri);
    context.subscriptions.push(
        provider,
        vscode.window.registerWebviewViewProvider(structureViewId, provider),
        vscode.commands.registerCommand(showStructureCommandId, async () => {
            await vscode.commands.executeCommand(`${structureViewId}.focus`);
        }),
    );

    return {
        onDidResolveStructureView: provider.onDidResolveView,
        get hasResolvedStructureView(): boolean {
            return provider.hasResolvedView;
        },
    };
}

export function deactivate(): void {
}
