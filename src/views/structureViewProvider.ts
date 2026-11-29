import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { renderWebviewHtml } from "./webviewHtml";

/** Hosts the structure view webview; the tree itself is rendered by later work. */
export class StructureViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private readonly resolvedEmitter = new vscode.EventEmitter<void>();
    private resolved = false;

    public constructor(private readonly extensionUri: vscode.Uri) {
    }

    /** Fires each time VS Code asks the provider to initialize the view. */
    public readonly onDidResolveView: vscode.Event<void> = this.resolvedEmitter.event;

    /** True once the view has been initialized at least once. */
    public get hasResolvedView(): boolean {
        return this.resolved;
    }

    public resolveWebviewView(webviewView: vscode.WebviewView): void {
        const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
        const webview = webviewView.webview;
        webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
        webview.html = renderWebviewHtml({
            cspSource: webview.cspSource,
            nonce: randomBytes(16).toString("base64"),
            scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "main.js")).toString(),
        });
        this.resolved = true;
        this.resolvedEmitter.fire();
    }

    public dispose(): void {
        this.resolvedEmitter.dispose();
    }
}
