import { posix } from "node:path";
import type { AnalysisResult, DocumentSnapshot, SourceLanguage } from "../models/analysis";
import { AnalyzerFault, AnalyzerRequestError } from "./analyzerClient";
import type { AnalyzerClient } from "./analyzerClient";

const editDebounceMs = 200;
const retryDelayMs = 500;

export interface SourceDocument {
    readonly scheme: string;
    readonly path: string;
    readonly uri: string;
    readonly version: number;
    readonly languageId: string;
    readonly eol: "lf" | "crlf";
    getText(): string;
}

export type DocumentAnalysisState =
    | { readonly kind: "hidden" | "unsupported" | "loading" }
    | { readonly kind: "result"; readonly result: AnalysisResult }
    | { readonly kind: "failure"; readonly canRetry: true };

/** Use the URI path for named files and the language mode for untitled or extensionless documents. */
export function captureSnapshot(document: SourceDocument | undefined): DocumentSnapshot | undefined {
    const language = document === undefined ? undefined : sourceLanguage(document);
    if (document === undefined || language === undefined) {
        return undefined;
    }
    return { uri: document.uri, version: document.version, language, text: document.getText(), eol: document.eol };
}

function sourceLanguage(document: SourceDocument): SourceLanguage | undefined {
    if (document.scheme !== "file" && document.scheme !== "untitled") {
        return undefined;
    }
    const extension = posix.extname(document.path).toLowerCase();
    if (document.scheme === "untitled" || extension === "") {
        const language = document.languageId;
        return language === "csharp" || language === "xaml" || language === "xml" ? language : undefined;
    }
    switch (extension) {
        case ".cs": return "csharp";
        case ".xaml": return "xaml";
        case ".xml": return "xml";
        default: return undefined;
    }
}

/** Tracks the currently visible editor, discards stale results and coordinates recovery. */
export class DocumentService {
    private visible = false;
    private generation = 0;
    private timer?: NodeJS.Timeout;
    private editDeadline?: number;
    private recovery?: { readonly deadline: number; readonly timer: NodeJS.Timeout };
    private retrying = false;
    // An acknowledgement alone does not reset the budget if the replacement fails while idle.
    private recoveryAttempted = false;
    private visibilityEpoch = 0;
    private blocked = false;
    private currentState: DocumentAnalysisState = { kind: "hidden" };

    public constructor(
        private readonly analyzer: Pick<AnalyzerClient, "analyze" | "discardQueuedAnalysis">,
        private readonly activeDocument: () => SourceDocument | undefined,
        private readonly publish: (state: DocumentAnalysisState) => void,
    ) {}

    public get state(): DocumentAnalysisState {
        return this.currentState;
    }

    /** The structure view supplies its visibility when it is connected. */
    public setVisible(visible: boolean): void {
        if (visible !== this.visible) {
            this.visible = visible;
            this.visibilityEpoch++;
            this.refresh();
        }
    }

    public activeEditorChanged(): void {
        this.refresh();
    }

    public documentChanged(uri: string): void {
        if (this.activeDocument()?.uri === uri) {
            this.refresh(performance.now() + editDebounceMs);
        }
    }

    /** Starts a fresh analysis after the user selects Retry Analysis. */
    public retry(): void {
        if (this.visible && this.blocked) {
            this.blocked = false;
            this.recoveryAttempted = false;
            this.refresh();
        }
    }

    /** Handle a fault from the current analyzer connection, including idle exits. */
    public recoverAfterTransportFailure(): void {
        if (!this.visible || this.blocked || this.recovery !== undefined) {
            return;
        }

        // A response already delivered by the failed connection may still be waiting for adoption.
        this.generation++;
        this.retrying = false;
        if (!this.hasSupportedDocument()) {
            this.recoveryAttempted = false;
            return;
        }
        if (this.recoveryAttempted) {
            this.blockRecovery();
        } else {
            this.queueRecovery();
        }
    }

    public dispose(): void {
        this.setVisible(false);
    }

    private refresh(editDeadline?: number): void {
        this.editDeadline = editDeadline;
        const generation = ++this.generation;
        clearTimeout(this.timer);
        this.analyzer.discardQueuedAnalysis();
        if (!this.visible) {
            clearTimeout(this.recovery?.timer);
            this.recovery = undefined;
            this.retrying = false;
            this.recoveryAttempted = false;
            this.setState({ kind: "hidden" });
        } else if (!this.hasSupportedDocument()) {
            this.setState({ kind: "unsupported" });
        } else if (this.blocked) {
            this.setState({ kind: "failure", canRetry: true });
        } else if (this.recovery) {
            this.setState({ kind: "loading" });
            this.scheduleRecovery(this.recovery.deadline);
        } else if (!this.retrying) {
            const analyze = (): void => this.start(generation, false);
            const delay = Math.max(0, Math.ceil((editDeadline ?? 0) - performance.now()));
            if (delay === 0) {
                analyze();
            } else {
                this.setState({ kind: "loading" });
                this.timer = setTimeout(analyze, delay);
            }
        } else {
            // Keep the view in sync with the editor while the analyzer is recovering.
            this.setState({ kind: "loading" });
        }
    }

    private start(generation: number, recovering: boolean): void {
        const snapshot = captureSnapshot(this.activeDocument());
        if (snapshot === undefined) {
            this.setState({ kind: "unsupported" });
            return;
        }
        const visibilityEpoch = this.visibilityEpoch;
        this.retrying = recovering;
        if (recovering) {
            this.recoveryAttempted = true;
        }
        this.setState({ kind: "loading" });
        void this.analyzer.analyze(snapshot).then(result => {
            if (visibilityEpoch !== this.visibilityEpoch) {
                return;
            }
            if (recovering) {
                this.retrying = false;
            }
            const current = this.activeDocument();
            if (this.visible && generation === this.generation && current?.uri === result.uri
                && current.version === result.version && sourceLanguage(current) === snapshot.language
                && result.uri === snapshot.uri && result.version === snapshot.version) {
                if (!recovering) {
                    this.recoveryAttempted = false;
                }
                this.setState({ kind: "result", result });
            } else if (recovering && generation !== this.generation && this.recovery === undefined && !this.blocked) {
                // Resume the latest editor change at its original deadline, even if no timer was armed during recovery.
                this.refresh(this.editDeadline);
            }
        }, (error: unknown) => {
            // Connection faults are handled by the analyzer's notification, including those without pending requests.
            if (error instanceof AnalyzerFault || visibilityEpoch !== this.visibilityEpoch || this.blocked || this.recovery !== undefined
                || (error instanceof AnalyzerRequestError && error.code === "superseded")) {
                return;
            }
            if (recovering) {
                this.retrying = false;
            }
            if (!this.hasSupportedDocument()) {
                this.setState({ kind: "unsupported" });
                return;
            }
            if (recovering || generation === this.generation) {
                this.blockRecovery();
            }
        });
    }

    private blockRecovery(): void {
        this.blocked = true;
        this.analyzer.discardQueuedAnalysis();
        clearTimeout(this.timer);
        this.setState({ kind: "failure", canRetry: true });
    }

    private queueRecovery(): void {
        clearTimeout(this.timer);
        this.scheduleRecovery(performance.now() + retryDelayMs);
        this.setState({ kind: "loading" });
    }

    private scheduleRecovery(deadline: number): void {
        clearTimeout(this.recovery?.timer);
        // Recovery may wait for an edit, but edits and editor switches never shorten the transport delay.
        const delay = Math.ceil(Math.max(deadline, this.editDeadline ?? 0) - performance.now());
        if (delay > 0) {
            const timer = setTimeout(() => this.scheduleRecovery(deadline), delay);
            this.recovery = { deadline, timer };
        } else {
            this.recovery = undefined;
            this.start(this.generation, true);
        }
    }

    private setState(state: DocumentAnalysisState): void {
        this.currentState = state;
        this.publish(state);
    }

    private hasSupportedDocument(): boolean {
        const document = this.activeDocument();
        return document !== undefined && sourceLanguage(document) !== undefined;
    }
}
