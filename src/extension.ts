import * as vscode from "vscode";
import { showStructureCommandId, structureViewId } from "./identifiers";
import { analyzerExecutable, AnalyzerClient } from "./services/analyzerClient";
import { DocumentService } from "./services/documentService";
import type { DocumentAnalysisState, SourceDocument } from "./services/documentService";
import { StructureViewProvider } from "./views/structureViewProvider";

let analyzer: AnalyzerClient | undefined;
let documents: DocumentService | undefined;

/** Host observation points and the document analysis interface for the structure view. */
export interface ExtensionApi {
    readonly onDidResolveStructureView: vscode.Event<void>;
    readonly hasResolvedStructureView: boolean;
    readonly documentAnalysis: Pick<DocumentService, "state" | "setVisible" | "retry">;
    readonly onDidChangeDocumentAnalysis: vscode.Event<DocumentAnalysisState>;
}

export function activate(context: vscode.ExtensionContext): ExtensionApi {
    const output = vscode.window.createOutputChannel("C# File Structure");
    const changed = new vscode.EventEmitter<DocumentAnalysisState>();
    analyzer = new AnalyzerClient(analyzerExecutable(context.extensionPath), [], (code, recoverable) => {
        output.appendLine(code);
        if (recoverable) {
            documents?.recoverAfterTransportFailure();
        }
    });
    const service = new DocumentService(analyzer, activeSourceDocument, state => {
        provider.updateAnalysis(state);
        changed.fire(state);
    });
    const provider = new StructureViewProvider(context.extensionUri, service, analyzer);
    let diffTabActive = isDiffTabActive();
    documents = service;
    context.subscriptions.push(
        provider,
        output,
        changed,
        service,
        vscode.window.onDidChangeActiveTextEditor(() => {
            provider.invalidateEdit();
            diffTabActive = isDiffTabActive();
            service.activeEditorChanged();
        }),
        vscode.window.tabGroups.onDidChangeTabs(() => {
            const current = isDiffTabActive();
            if (diffTabActive !== current) {
                provider.invalidateEdit();
                diffTabActive = current;
                service.activeEditorChanged();
            }
        }),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
            if (contentChanges.length > 0) {
                const uri = document.uri.toString();
                provider.editorContentChanged(uri);
                service.documentChanged(uri);
            }
        }),
        vscode.workspace.onDidOpenTextDocument(document => {
            if (vscode.window.activeTextEditor?.document === document) {
                service.activeEditorChanged();
            }
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            const uri = vscode.window.activeTextEditor?.document.uri;
            if (event.affectsConfiguration("csharpFileStructure.xmlSchemaPath", uri)) {
                provider.schemaConfigurationChanged();
            }
            if (event.affectsConfiguration("files.readonlyInclude", uri)
                || event.affectsConfiguration("files.readonlyExclude", uri)) {
                provider.invalidateEdit();
            }
            if (uri?.scheme === "file" && (event.affectsConfiguration("files.readonlyInclude", uri)
                || event.affectsConfiguration("files.readonlyExclude", uri))) {
                provider.updateAnalysis(service.state);
            } else if (event.affectsConfiguration("csharpFileStructure.autoNavigate")
                || event.affectsConfiguration("csharpFileStructure.showRegionFrames")) {
                provider.publish();
            }
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => provider.schemaConfigurationChanged()),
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
        documentAnalysis: service,
        onDidChangeDocumentAnalysis: changed.event,
    };
}

export async function deactivate(): Promise<void> {
    documents?.dispose();
    await analyzer?.shutdown();
    documents = undefined;
    analyzer = undefined;
}

function activeSourceDocument(): SourceDocument | undefined {
    const document = vscode.window.activeTextEditor?.document;
    if (document === undefined || vscode.env.remoteName !== undefined || isDiffTabActive()) {
        return undefined;
    }
    return {
        scheme: document.uri.scheme,
        path: document.uri.path,
        uri: document.uri.toString(),
        version: document.version,
        languageId: document.languageId,
        eol: document.eol === vscode.EndOfLine.CRLF ? "crlf" : "lf",
        getText: () => document.getText(),
    };
}

function isDiffTabActive(): boolean {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputTextDiff || input instanceof vscode.TabInputNotebookDiff;
}
