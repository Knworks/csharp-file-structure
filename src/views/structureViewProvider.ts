import { randomBytes } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import * as vscode from "vscode";
import type { SourceRange } from "../models/analysis";
import type { HostMessage, TreeKey } from "../models/viewProtocol";
import type { DocumentAnalysisState, DocumentService } from "../services/documentService";
import { StructureService } from "../services/structureService";
import { renderWebviewHtml } from "./webviewHtml";

function isTreeKey(value: unknown): value is TreeKey {
    return value === "ArrowUp" || value === "ArrowDown" || value === "ArrowLeft"
        || value === "ArrowRight" || value === "Home" || value === "End";
}

/** Uses VS Code's own glob syntax to evaluate the effective per-resource settings. */
function isConfiguredReadonly(document: vscode.TextDocument): boolean {
    if (document.uri.scheme !== "file") {
        return false;
    }
    const settings = vscode.workspace.getConfiguration("files", document.uri);
    const folder = vscode.workspace.getWorkspaceFolder(document.uri);
    const matches = (setting: "readonlyInclude" | "readonlyExclude"): boolean => {
        const patterns = settings.get<unknown>(setting);
        if (typeof patterns !== "object" || patterns === null || Array.isArray(patterns)) {
            return false;
        }
        return Object.entries(patterns).some(([value, enabled]) => {
            const pattern = value.trim().replace(/^[A-Z](?=:)/, drive => drive.toLowerCase());
            if (enabled !== true || !pattern) {
                return false;
            }
            const scoped = folder && !isAbsolute(pattern) ? new vscode.RelativePattern(folder, pattern) : pattern;
            return vscode.languages.match({ pattern: scoped }, document) > 0;
        });
    };
    return matches("readonlyInclude") && !matches("readonlyExclude");
}

/** Connects VS Code's view lifecycle and editor actions to Host-owned structure state. */
export class StructureViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
    private readonly resolvedEmitter = new vscode.EventEmitter<void>();
    private readonly structure = new StructureService();
    private readonly documentIdentities = new WeakMap<vscode.TextDocument, object>();
    private view?: vscode.WebviewView;
    private bindings: vscode.Disposable[] = [];
    private ready = false;
    private resolved = false;
    private updatingSetting = false;
    private checkedDocument?: vscode.TextDocument;
    private readonlyFile = false;

    public constructor(private readonly extensionUri: vscode.Uri, private readonly documents: DocumentService) {}

    /** Fires each time VS Code asks the provider to initialize the view. */
    public readonly onDidResolveView: vscode.Event<void> = this.resolvedEmitter.event;

    /** True once the view has been initialized at least once. */
    public get hasResolvedView(): boolean {
        return this.resolved;
    }

    public resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.release();
        this.view = webviewView;
        const webviewRoot = vscode.Uri.joinPath(this.extensionUri, "dist", "webview");
        const webview = webviewView.webview;
        webview.options = { enableScripts: true, localResourceRoots: [webviewRoot] };
        this.bindings = [
            webview.onDidReceiveMessage((value: unknown) => this.receive(value)),
            webviewView.onDidChangeVisibility(() => this.documents.setVisible(webviewView.visible)),
            webviewView.onDidDispose(() => this.release()),
        ];
        webview.html = renderWebviewHtml({
            cspSource: webview.cspSource,
            nonce: randomBytes(16).toString("base64"),
            scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "main.js")).toString(),
            stylesUri: webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "styles.css")).toString(),
            iconsUri: webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, "codicon.css")).toString(),
        });
        this.documents.setVisible(webviewView.visible);
        this.resolved = true;
        this.resolvedEmitter.fire();
    }

    public updateAnalysis(state: DocumentAnalysisState): void {
        const document = vscode.window.activeTextEditor?.document;
        if (this.checkedDocument !== document || state.kind === "hidden") {
            this.checkedDocument = state.kind === "hidden" ? undefined : document;
            this.readonlyFile = false;
            if (document?.uri.scheme === "file" && this.view?.visible) {
                void vscode.workspace.fs.stat(document.uri).then(stat => {
                    if (this.checkedDocument === document && ((stat.permissions ?? 0) & vscode.FilePermission.Readonly)) {
                        this.readonlyFile = true;
                        this.updateAnalysis(this.documents.state);
                    }
                }, () => undefined);
            }
        }
        this.structure.update(document && {
            identity: this.identityOf(document),
            uri: document.uri.toString(), version: document.version,
            filename: posix.basename(document.uri.path) || document.fileName,
            path: document.isUntitled ? document.fileName : document.uri.fsPath,
            languageId: document.languageId,
            readonly: this.readonlyFile || vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) === false
                || isConfiguredReadonly(document),
        }, state);
        this.publish(state.kind === "result" ? "structure" : state.kind === "failure" ? "error" : "state");
    }

    public publish(type: HostMessage["type"] = "state"): void {
        if (this.ready && this.view?.visible) {
            const message: HostMessage = { type, state: this.structure.state(this.autoNavigate) };
            void this.view.webview.postMessage(message);
        }
    }

    public dispose(): void {
        this.release();
        this.resolvedEmitter.dispose();
    }

    private get autoNavigate(): boolean {
        return vscode.workspace.getConfiguration("csharpFileStructure").get<boolean>("autoNavigate", true);
    }

    private identityOf(document: vscode.TextDocument): object {
        const identity = this.documentIdentities.get(document) ?? {};
        this.documentIdentities.set(document, identity);
        return identity;
    }

    private release(): void {
        this.ready = false;
        this.view = undefined;
        for (const binding of this.bindings) {
            binding.dispose();
        }
        this.bindings = [];
        this.documents.setVisible(false);
    }

    private receive(input: unknown): void {
        if (!this.view?.visible || typeof input !== "object" || input === null || Array.isArray(input)) {
            return;
        }
        const message = input as Record<string, unknown>;
        if (message.type === "ready") {
            this.ready = true;
            this.publish();
            return;
        }
        if (!this.ready) {
            return;
        }
        if (message.type === "toggleAutoNavigate") {
            void this.toggleAutoNavigate();
            return;
        }
        const editor = vscode.window.activeTextEditor;
        if (!editor || !this.structure.accepts(message) || editor.document.uri.toString() !== message.uri
            || editor.document.version !== message.version) {
            return;
        }
        const id = typeof message.id === "string" ? message.id : undefined;
        switch (message.type) {
            case "filter":
                if (typeof message.query === "string" && message.query.length <= 262_144) {
                    this.structure.filter(message.query);
                }
                break;
            case "select":
                if (id && (message.mode === "single" || message.mode === "toggle" || message.mode === "range")
                    && this.structure.select(id, message.mode) && message.mode === "single" && this.autoNavigate) {
                    this.reveal(editor, this.structure.navigation(id, "automatic"), false);
                }
                break;
            case "navigate":
                if (id && (message.mode === "enter" || message.mode === "doubleClick")) {
                    this.reveal(editor, this.structure.navigation(id, message.mode), true);
                }
                break;
            case "expand":
                if (message.all === "open" || message.all === "close") {
                    this.structure.expandAll(message.all === "open");
                } else if (id) {
                    this.structure.expand(id);
                }
                break;
            case "focus":
                if (id && (message.key === undefined || isTreeKey(message.key))) {
                    this.structure.moveFocus(id, message.key, message.range === true);
                }
                break;
            case "scroll":
                if (id && typeof message.offset === "number" && Number.isFinite(message.offset)
                    && message.offset >= 0 && message.offset < 24) {
                    this.structure.rememberScroll(id, message.offset);
                }
                return;
            case "retry": this.documents.retry(); break;
            default: return;
        }
        this.publish();
    }

    private reveal(editor: vscode.TextEditor, range: SourceRange | undefined, explicit: boolean): void {
        if (!range) {
            return;
        }
        const start = editor.document.positionAt(range.start);
        const end = editor.document.positionAt(range.end);
        editor.selection = new vscode.Selection(start, end);
        editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        if (explicit) {
            void vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false })
                .then(undefined, () => undefined);
        }
    }

    private async toggleAutoNavigate(): Promise<void> {
        if (this.updatingSetting) {
            return;
        }
        this.updatingSetting = true;
        try {
            await vscode.workspace.getConfiguration("csharpFileStructure").update(
                "autoNavigate", !this.autoNavigate, vscode.ConfigurationTarget.Global);
        } catch {
            void vscode.window.showWarningMessage("自動移動の設定を更新できませんでした");
        } finally {
            this.updatingSetting = false;
            this.publish();
        }
    }
}
