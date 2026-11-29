import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { renderWebviewHtml } from "./webviewHtml";

/** Hosts the structure view webview; the tree itself is rendered by later work. */
export class StructureViewProvider implements vscode.WebviewViewProvider {
    public constructor(private readonly extensionUri: vscode.Uri) {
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
    }
}
