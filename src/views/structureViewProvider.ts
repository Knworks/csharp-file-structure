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
import { readLocalXmlSchema, sameSchema } from "../services/localXmlSchema";
import { StructureService } from "../services/structureService";
import { exportExtensions, serializeStructure } from "../services/structureExport";
import type { ExportFormat } from "../services/structureExport";
import { renderWebviewHtml } from "./webviewHtml";

function isTreeKey(value: unknown): value is TreeKey {
    return value === "ArrowUp" || value === "ArrowDown" || value === "ArrowLeft"
        || value === "ArrowRight" || value === "Home" || value === "End";
}

const editActions: readonly EditAction[] = ["moveUp", "moveDown", "wrapRegion", "unwrapRegion"];
const staleEdit = "文書または選択が変更されたため、編集しませんでした。現在の構造で選び直してください";
const failedEdit = "編集を適用できませんでした。構造を更新します";
const readonlyEdit = "読み取り専用のため、変更を適用できません";
const staleExport = "対象の文書または検索条件が変わりました。現在の結果から出力し直してください";
const cancelledExport = "出力を取り消しました";
const saveMessages: Readonly<Record<SaveStatus, string>> = {
    saved: "構造を保存しました",
    stale: staleExport,
    source: "元の文書と同じファイルには保存できません。別の名前を選んでください",
    exists: "保存先が既に存在します。別の名前を選んでください",
    conflict: "保存中に同じ名前のファイルが作成されました。別の名前を選んでください",
    linkUnsupported: "保存先のファイルシステムはハードリンクに対応していません。コピーは利用できます",
    linkFailed: "保存先を確定できませんでした。ハードリンクの対応状況と保存先の権限を確認してください。コピーは利用できます",
    failed: "構造を保存できませんでした。保存先と書き込み権限を確認してください",
};
const editReasons: Readonly<Record<string, string>> = {
    "non-region-directive": "プリプロセッサの影響範囲を確定できないため編集できません",
    "crossing-region": "宣言と交差するRegionがあるため編集できません",
    "initializer-order": "初期化順が変わる可能性があるため移動できません",
    "implicit-enum-value": "列挙値が変わる可能性があるため移動できません",
    "ambiguous-edit-range": "コメントを含む編集範囲を確定できません",
    "mixed-content": "テキストまたはCDATAを含む文書は移動できません",
    "xml-space": "xml:space を含む文書は移動できません",
    "xml-sibling-trivia": "コメントまたは処理命令の所属を確定できません",
    "xaml-resource-order": "リソースの定義順と参照関係を保つため、この要素は移動できません",
    "xsd-invalid": "設定したXMLスキーマに適合しないため、この移動はできません",
    "reparse-mismatch": "編集後の構造を確認できませんでした",
    "unchanged": "編集後の本文が現在の本文と同じです",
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
    private readonly editingXml = new Set<string>();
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

    public schemaConfigurationChanged(): void {
        const uri = vscode.window.activeTextEditor?.document.uri.toString();
        if (uri && this.editingXml.has(uri)) {
            this.invalidateEdit();
        }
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
                    reasons[action] = "編集処理中です";
                }
            }
            if (this.exporting && !reasons.export) {
                reasons.export = "出力処理中です";
            }
            const showRegionFrames = vscode.workspace.getConfiguration("csharpFileStructure").get<boolean>("showRegionFrames", true);
            const message: HostMessage = { type, state: { ...state, reasons }, showRegionFrames, finishedAction,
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
        switch (message.type) {
            case "move":
                if (message.direction === "up" || message.direction === "down") {
                    void this.edit(editor, message, message.direction === "up" ? "moveUp" : "moveDown");
                }
                return;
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
            case "retry": this.documents.retry(); break;
            default: return;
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
            const operation = await vscode.window.showQuickPick(["保存", "コピー"], {
                title: `出力方法 — ${snapshot.filename}`,
                placeHolder: "保存またはクリップボードへのコピーを選択",
            });
            if (!proceed(operation)) {
                return;
            }
            copying = operation === "コピー";
            const formats = (Object.keys(exportExtensions) as ExportFormat[])
                .map(format => ({ label: format }));
            const selectedFormat = await vscode.window.showQuickPick(formats, {
                title: `出力形式 — ${snapshot.filename}`,
                placeHolder: "TEXT・XML・HTMLから選択",
            });
            if (!proceed(selectedFormat)) {
                return;
            }
            const format = selectedFormat.label;

            const content = serializeStructure(snapshot, format);
            if (copying) {
                if (isCurrent()) {
                    await vscode.env.clipboard.writeText(content);
                    report("構造をクリップボードにコピーしました");
                } else {
                    report(staleExport);
                }
                return;
            }

            const extension = exportExtensions[format];
            const source = document.uri.scheme === "file" ? document.uri : undefined;
            const directory = source ? vscode.Uri.joinPath(source, "..") : vscode.Uri.file(homedir());
            const destination = await vscode.window.showSaveDialog({
                title: `構造を保存 — ${snapshot.filename}`,
                defaultUri: vscode.Uri.joinPath(directory, `${snapshot.filename}.structure.${extension}`),
                filters: { [format]: [extension] },
            });
            if (!proceed(destination)) {
                return;
            }
            if (destination.scheme !== "file") {
                report("ローカルファイルを保存先に選んでください", true);
                return;
            }

            const result = await saveNewExport(destination.fsPath, source?.fsPath, content, isCurrent);
            const cleanup = result.cleanupFailed ? "。一時ファイルを削除できませんでした" : "";
            report(saveMessages[result.status] + cleanup,
                result.cleanupFailed || (result.status !== "saved" && result.status !== "stale"));
        } catch {
            report(copying ? "構造をクリップボードにコピーできませんでした" : saveMessages.failed, true);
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
        const moving = action === "moveUp" || action === "moveDown";
        const xml = snapshot.language === "xml";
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
        if (xml) {
            this.editingXml.add(uri);
        }
        status(moving ? "移動できるか確認中…" : "Regionを確認中…");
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
            if (moving) {
                operation = { kind: "move", ids: initial.selected, direction: action === "moveUp" ? "up" : "down" };
            } else if (action === "wrapRegion") {
                const name = await vscode.window.showInputBox({
                    title: "Regionで囲む", placeHolder: "Region名", prompt: "Region名を入力してください",
                    validateInput: value => !value.trim() || /[\r\n\u0085\u2028\u2029]/u.test(value)
                        ? "改行を含まないRegion名を入力してください" : undefined,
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
            const schema = xml ? await readLocalXmlSchema(document.uri) : undefined;
            if (!current()) {
                discard();
                return;
            }
            const plan = await this.analyzer.planEdit({ ...snapshot, filtered: false, operation,
                ...(schema?.text === undefined ? {} : { xsdText: schema.text }) });
            if (!current() || plan.uri !== uri || plan.version !== snapshot.version) {
                discard();
                return;
            }
            if (plan.rejectionReason) {
                status(editReasons[plan.rejectionReason] ?? "選択した範囲は編集できません");
                return;
            }
            if (moving) {
                const direction = action === "moveUp" ? "上" : "下";
                const detail = snapshot.language === "csharp" ? "宣言順が変わります。コードを利用する処理に影響する場合があります"
                    : snapshot.language === "xaml" ? "描画順や画面の動作が変わる場合があります"
                        : "要素順が変わります。読み取り側の処理に影響する場合があります";
                const schemaNote = plan.warnings.includes("xsd-not-evaluated")
                    ? schema?.setting ? "\n設定したXMLスキーマで検証できませんでした（未評価）" : "\nXMLスキーマは未評価です"
                    : plan.warnings.includes("xsd-valid") ? "\n設定したXMLスキーマに適合しています" : "";
                const confirm = await vscode.window.showWarningMessage(
                    `${initial.filename} の選択${initial.selected.length}件を${direction}へ移動しますか？`,
                    { modal: true, detail: detail + schemaNote }, "移動する");
                returnToView();
                if (confirm !== "移動する") {
                    status("");
                    return;
                }
            }

            const [latestSchema, readonly] = await Promise.all([
                xml ? readLocalXmlSchema(document.uri) : undefined, this.checkFileReadonly(document),
            ]);
            if (!current() || !sameSchema(schema, latestSchema)) {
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
            this.editingXml.delete(uri);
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

function sameSelection(left: readonly string[], right: readonly unknown[]): boolean {
    return left.length === right.length && left.every((id, index) => id === right[index]);
}
