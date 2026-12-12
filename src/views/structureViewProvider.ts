import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, posix } from "node:path";
import * as vscode from "vscode";
import type { EditRequest, SourceRange } from "../models/analysis";
import type { DialogAction, EditAction, HostMessage, TreeKey } from "../models/viewProtocol";
import type { AnalyzerClient } from "../services/analyzerClient";
import type { DocumentAnalysisState, DocumentService } from "../services/documentService";
import { captureSnapshot } from "../services/documentService";
import { saveNewExport } from "../services/exportFile";
import type { SaveStatus } from "../services/exportFile";
import { StructureService } from "../services/structureService";
import { exportExtensions, serializeStructure } from "../services/structureExport";
import type { ExportFormat } from "../services/structureExport";
import { renderWebviewHtml, viewColorLabels } from "./webviewHtml";

function isTreeKey(value: unknown): value is TreeKey {
    return value === "ArrowUp" || value === "ArrowDown" || value === "ArrowLeft"
        || value === "ArrowRight" || value === "Home" || value === "End";
}

const editActions: readonly EditAction[] = ["wrapRegion", "unwrapRegion"];
const colorNames = Object.keys(viewColorLabels);
const hexColor = /^#[0-9a-f]{6}$/iu;
const staleEdit = "The document or selection changed. Select the items again to edit them.";
const failedEdit = "Could not apply the edit. Refreshing the structure.";
const readonlyEdit = "Cannot apply changes to a read-only document.";
const staleExport = "The document or search changed. Export the current results again.";
const cancelledExport = "Export canceled.";
const saveMessages: Readonly<Record<SaveStatus, string>> = {
    saved: "Structure saved.",
    stale: staleExport,
    source: "Cannot save over the source document. Choose a different file name.",
    exists: "The destination already exists. Choose a different file name.",
    conflict: "A file with the same name was created while saving. Choose a different file name.",
    linkUnsupported: "The destination file system does not support hard links. You can still copy the structure.",
    linkFailed: "Could not finalize the export. Check hard-link support and destination permissions. You can still copy the structure.",
    failed: "Could not save the structure. Check the destination and write permissions.",
};
const editReasons: Readonly<Record<string, string>> = {
    "non-region-directive": "Cannot edit because the scope of the preprocessor directives is unclear.",
    "crossing-region": "Cannot edit because a region crosses a declaration boundary.",
    "ambiguous-edit-range": "Cannot determine the edit range, including its comments.",
    "reparse-mismatch": "Could not verify the structure after the edit.",
    "unchanged": "The edit would leave the document unchanged.",
};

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
    private readonlyCheck = 0;
    private readonly editing = new Set<string>();
    private editEpoch = 0;
    private filterEpoch = 0;
    private exporting = false;
    private statusUri?: string;
    private editStatus = "";

    public constructor(private readonly extensionUri: vscode.Uri, private readonly documents: DocumentService,
        private readonly analyzer: Pick<AnalyzerClient, "planEdit">) {}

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
            webviewView.onDidChangeVisibility(() => {
                this.invalidateEdit();
                this.documents.setVisible(webviewView.visible);
            }),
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
        const view = this.view;
        if (this.checkedDocument !== document || state.kind === "hidden") {
            this.statusUri = undefined;
            this.checkedDocument = state.kind === "hidden" ? undefined : document;
            this.readonlyFile = false;
        }

        const check = ++this.readonlyCheck;
        this.publishAnalysis(document, state);
        if (state.kind !== "result" || document?.uri.scheme !== "file" || !view?.visible
            || state.result.uri !== document.uri.toString() || state.result.version !== document.version) {
            return;
        }

        const version = document.version;
        void this.checkFileReadonly(document).then(readonly => {
            if (check === this.readonlyCheck && this.view === view && view.visible
                && vscode.window.activeTextEditor?.document === document && document.version === version
                && this.readonlyFile !== readonly) {
                this.readonlyFile = readonly;
                this.publishAnalysis(document, state);
            }
        }, () => undefined);
    }

    private async checkFileReadonly(document: vscode.TextDocument): Promise<boolean> {
        if (document.uri.scheme !== "file") {
            return false;
        }
        const stat = await vscode.workspace.fs.stat(document.uri);
        if ((stat.permissions ?? 0) & vscode.FilePermission.Readonly) {
            return true;
        }
        try {
            await access(document.uri.fsPath, constants.W_OK);
            return false;
        } catch (error) {
            if (error instanceof Error && "code" in error
                && (error.code === "EACCES" || error.code === "EPERM" || error.code === "EROFS")) {
                return true;
            }
            throw error;
        }
    }

    private publishAnalysis(document: vscode.TextDocument | undefined, state: DocumentAnalysisState): void {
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

    public invalidateEdit(): void {
        this.editEpoch++;
    }

    public editorContentChanged(uri: string): void {
        if (this.statusUri === uri && !this.editing.has(uri)) {
            this.statusUri = undefined;
        }
    }

    public publish(type: HostMessage["type"] = "state", finishedAction?: DialogAction): void {
        if (this.ready && this.view?.visible) {
            const state = this.structure.state(this.autoNavigate);
            const uri = state.target?.uri;
            const pending = uri !== undefined && this.editing.has(uri);
            const reasons = { ...state.reasons };
            if (pending) {
                for (const action of editActions) {
                    reasons[action] = "Applying an edit…";
                }
            }
            if (this.exporting && !reasons.export) {
                reasons.export = "Exporting…";
            }
            const settings = vscode.workspace.getConfiguration("csharpFileStructure");
            const showRegionFrames = settings.get<boolean>("showRegionFrames", false);
            const configuredColors = settings.get<Record<string, unknown>>("colors");
            const colors = Object.fromEntries(colorNames.map(name => {
                const color = configuredColors?.[name];
                return [name, typeof color === "string" && hexColor.test(color) ? color : ""];
            }));
            const message: HostMessage = { type, state: { ...state, reasons }, showRegionFrames, colors, finishedAction,
                editStatus: uri !== undefined && this.statusUri === uri ? this.editStatus : "" };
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
        this.invalidateEdit();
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
        if (message.type === "setViewColor") {
            const { name, value } = message;
            if (typeof name === "string" && colorNames.includes(name)
                && typeof value === "string" && (value === "" || hexColor.test(value))) {
                void this.setViewColor(name, value);
            }
            return;
        }
        const editor = vscode.window.activeTextEditor;
        if (!editor || !this.structure.accepts(message) || editor.document.uri.toString() !== message.uri
            || editor.document.version !== message.version) {
            return;
        }
        const id = typeof message.id === "string" ? message.id : undefined;
        if (message.type === "scroll") {
            if (id && typeof message.offset === "number" && Number.isFinite(message.offset)
                && message.offset >= 0 && message.offset < 24) {
                this.structure.rememberScroll(id, message.offset);
            }
            return;
        }
        const previous = this.structure.state(this.autoNavigate);
        let revealId: string | undefined;
        switch (message.type) {
            case "stepSelection":
                if (message.direction === "previous" || message.direction === "next") {
                    revealId = this.structure.stepSelection(message.direction);
                }
                break;
            case "wrapRegion":
            case "unwrapRegion":
                void this.edit(editor, message, message.type);
                return;
            case "export":
                void this.exportStructure(editor, message);
                return;
            case "filter":
                if (typeof message.query === "string" && message.query.length <= 262_144) {
                    this.structure.filter(message.query);
                }
                break;
            case "select":
                if (id && (message.mode === "single" || message.mode === "toggle" || message.mode === "range")
                    && this.structure.select(id, message.mode) && message.mode === "single") {
                    revealId = id;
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
            case "retry": this.documents.retry(); break;
            default: return;
        }
        if (revealId && previous.autoNavigate) {
            this.reveal(editor, this.structure.navigation(revealId, "automatic"), false);
        }
        const current = this.structure.state(this.autoNavigate);
        if (previous.query !== current.query) {
            this.filterEpoch++;
        }
        if (previous.query !== current.query || !sameSelection(previous.selected, current.selected)) {
            this.invalidateEdit();
            if (!this.editing.has(editor.document.uri.toString())) {
                this.statusUri = undefined;
            }
        }
        this.publish();
    }

    private async exportStructure(editor: vscode.TextEditor, message: Record<string, unknown>): Promise<void> {
        const snapshot = this.structure.exportSnapshot(message.query);
        if (this.exporting || !snapshot) {
            return;
        }

        const document = editor.document;
        const view = this.view;
        const filterEpoch = this.filterEpoch;
        const sameOrigin = (): boolean => this.view === view && Boolean(view?.visible)
            && vscode.window.activeTextEditor === editor;
        const isCurrent = (): boolean => sameOrigin() && !document.isClosed && document.version === message.version
            && this.structure.accepts(message) && this.filterEpoch === filterEpoch;
        const report = (text: string, error = false): void => {
            void (error ? vscode.window.showErrorMessage(text) : vscode.window.showInformationMessage(text));
        };
        const proceed = <T>(choice: T | undefined): choice is T => {
            if (!isCurrent()) {
                report(staleExport);
                return false;
            }
            if (choice === undefined) {
                report(cancelledExport);
                return false;
            }
            return true;
        };

        this.exporting = true;
        this.publish();
        let copying = false;
        try {
            const operation = await vscode.window.showQuickPick(["Save", "Copy"], {
                title: `Export Method — ${snapshot.filename}`,
                placeHolder: "Choose whether to save or copy to the clipboard",
            });
            if (!proceed(operation)) {
                return;
            }
            copying = operation === "Copy";
            const formats = (Object.keys(exportExtensions) as ExportFormat[])
                .map(format => ({ label: format }));
            const selectedFormat = await vscode.window.showQuickPick(formats, {
                title: `Export Format — ${snapshot.filename}`,
                placeHolder: "Choose TEXT, XML, or HTML",
            });
            if (!proceed(selectedFormat)) {
                return;
            }
            const format = selectedFormat.label;

            const content = serializeStructure(snapshot, format);
            if (copying) {
                if (isCurrent()) {
                    await vscode.env.clipboard.writeText(content);
                    report("Structure copied to the clipboard.");
                } else {
                    report(staleExport);
                }
                return;
            }

            const extension = exportExtensions[format];
            const source = document.uri.scheme === "file" ? document.uri : undefined;
            const directory = source ? vscode.Uri.joinPath(source, "..") : vscode.Uri.file(homedir());
            const destination = await vscode.window.showSaveDialog({
                title: `Save Structure — ${snapshot.filename}`,
                defaultUri: vscode.Uri.joinPath(directory, `${snapshot.filename}.structure.${extension}`),
                filters: { [format]: [extension] },
            });
            if (!proceed(destination)) {
                return;
            }
            if (destination.scheme !== "file") {
                report("Choose a local file as the destination.", true);
                return;
            }

            const result = await saveNewExport(destination.fsPath, source?.fsPath, content, isCurrent);
            const cleanup = result.cleanupFailed ? " Could not remove the temporary file." : "";
            report(saveMessages[result.status] + cleanup,
                result.cleanupFailed || (result.status !== "saved" && result.status !== "stale"));
        } catch {
            report(copying ? "Could not copy the structure to the clipboard." : saveMessages.failed, true);
        } finally {
            this.exporting = false;
            this.publish("state", sameOrigin() ? "export" : undefined);
        }
    }

    private async edit(editor: vscode.TextEditor, message: Record<string, unknown>, action: EditAction): Promise<void> {
        const document = editor.document;
        const uri = document.uri.toString();
        const initial = this.structure.state(this.autoNavigate);
        if (this.editing.has(uri) || initial.reasons[action] || initial.query
            || !Array.isArray(message.ids) || !sameSelection(initial.selected, message.ids)) {
            return;
        }
        const snapshot = captureSnapshot({
            scheme: document.uri.scheme, path: document.uri.path, uri, version: document.version,
            languageId: document.languageId, eol: document.eol === vscode.EndOfLine.CRLF ? "crlf" : "lf",
            getText: () => document.getText(),
        });
        if (!snapshot) {
            return;
        }

        const view = this.view;
        const epoch = this.editEpoch;
        const current = (): boolean => {
            const state = this.structure.state(this.autoNavigate);
            return this.view === view && Boolean(view?.visible) && vscode.window.activeTextEditor === editor
                && !document.isClosed && document.version === snapshot.version && document.getText() === snapshot.text
                && this.editEpoch === epoch && this.structure.accepts(message) && !state.reasons[action]
                && !state.query && sameSelection(initial.selected, state.selected);
        };
        const sameOrigin = (): boolean => this.view === view && Boolean(view?.visible)
            && vscode.window.activeTextEditor === editor && this.editEpoch === epoch;
        const returnToView = (): void => {
            if (sameOrigin() && vscode.window.state.focused) {
                view?.show(false);
            }
        };
        const status = (reason: string): void => {
            if (vscode.window.activeTextEditor === editor) {
                this.statusUri = uri;
                this.editStatus = reason;
            }
        };
        const discard = (): void => {
            const activeUri = vscode.window.activeTextEditor?.document.uri.toString();
            if (this.view === view && activeUri !== undefined && (activeUri === uri || !this.editing.has(activeUri))) {
                this.statusUri = activeUri;
                this.editStatus = staleEdit;
            }
            this.documents.activeEditorChanged();
        };

        let applying = false;
        this.editing.add(uri);
        status("Checking region…");
        this.publish();
        try {
            if (await this.checkFileReadonly(document)) {
                status(readonlyEdit);
                if (this.checkedDocument === document) {
                    this.readonlyFile = true;
                    this.updateAnalysis(this.documents.state);
                }
                return;
            }
            if (!current()) {
                discard();
                return;
            }

            let operation: EditRequest["operation"];
            if (action === "wrapRegion") {
                const name = await vscode.window.showInputBox({
                    title: "Wrap in Region", placeHolder: "Region name", prompt: "Enter a region name",
                    validateInput: value => !value.trim() || /[\r\n\u0085\u2028\u2029]/u.test(value)
                        ? "Enter a region name without line breaks." : undefined,
                });
                returnToView();
                if (name === undefined) {
                    status("");
                    return;
                }
                operation = { kind: "wrapRegion", ids: initial.selected, name };
            } else {
                operation = { kind: "unwrapRegion", ids: [initial.selected[0]!] };
            }
            if (!current()) {
                discard();
                return;
            }
            const plan = await this.analyzer.planEdit({ ...snapshot, filtered: false, operation });
            if (!current() || plan.uri !== uri || plan.version !== snapshot.version) {
                discard();
                return;
            }
            if (plan.rejectionReason) {
                status(editReasons[plan.rejectionReason] ?? "Cannot edit the selected range.");
                return;
            }
            const readonly = await this.checkFileReadonly(document);
            if (!current()) {
                discard();
                return;
            }
            if (readonly || isConfiguredReadonly(document)
                || vscode.workspace.fs.isWritableFileSystem(document.uri.scheme) === false) {
                status(readonlyEdit);
                return;
            }
            const replacement = plan.replacements[0];
            if (!replacement) {
                status(failedEdit);
                this.documents.activeEditorChanged();
                return;
            }
            const { start, end } = replacement.range;
            const range = new vscode.Range(document.positionAt(start), document.positionAt(end));
            const inserted = replacement.text.replace(/\r\n|\r|\n/gu, snapshot.eol === "crlf" ? "\r\n" : "\n");
            const expected = snapshot.text.slice(0, start) + inserted + snapshot.text.slice(end);
            if (expected === snapshot.text || document.offsetAt(range.start) !== start || document.offsetAt(range.end) !== end) {
                status(failedEdit);
                this.documents.activeEditorChanged();
                return;
            }
            applying = true;
            const applied = await this.applyReplacement(editor, range, inserted);
            const success = applied && document.version > snapshot.version && document.getText() === expected;
            status(success ? "" : failedEdit);
            this.documents.activeEditorChanged();
        } catch {
            if (applying || current()) {
                status(failedEdit);
                this.documents.activeEditorChanged();
            } else {
                discard();
            }
        } finally {
            this.editing.delete(uri);
            this.publish("state", sameOrigin() ? action : undefined);
        }
    }

    private applyReplacement(editor: vscode.TextEditor, range: vscode.Range, text: string): Thenable<boolean> {
        return editor.edit(builder => builder.replace(range, text), { undoStopBefore: true, undoStopAfter: true });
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

    private async setViewColor(name: string, value: string): Promise<void> {
        try {
            await vscode.workspace.getConfiguration("csharpFileStructure")
                .update(`colors.${name}`, value || undefined, vscode.ConfigurationTarget.Global);
        } catch {
            void vscode.window.showWarningMessage("Could not update the color setting.");
        } finally {
            this.publish();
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
            void vscode.window.showWarningMessage("Could not update the Auto Navigate setting.");
        } finally {
            this.updatingSetting = false;
            this.publish();
        }
    }
}

function sameSelection(left: readonly string[], right: readonly unknown[]): boolean {
    return left.length === right.length && left.every((id, index) => id === right[index]);
}
