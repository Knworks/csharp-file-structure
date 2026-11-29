import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AnalysisResult, DocumentSnapshot, EditPlan, EditRequest } from "../models/analysis";
import { isAnalysisResult, isEditPlan, isObject } from "./analyzerResponse";

const protocolVersion = 1;
const documentLimit = 262_144;
const requestLimit = 2 * 1024 * 1024;
const responseLimit = 8 * 1024 * 1024;
const requestTimeoutMs = 3_000;
const shutdownTimeoutMs = 1_000;

type FaultCode = "start-failed" | "process-exited" | "transport-failed" | "invalid-response"
    | "response-frame-limit" | "incomplete-response-frame" | "timeout" | "shutdown-timeout";
type RequestCode = "stopped" | "superseded" | "busy" | "request-frame-limit" | "request-rejected";
type Method = "hello" | "analyze" | "planEdit" | "shutdown";
type DocumentMethod = "analyze" | "planEdit";
interface DocumentResults {
    analyze: AnalysisResult;
    planEdit: EditPlan;
}

export class AnalyzerFault extends Error {
    public constructor(public readonly code: FaultCode) {
        super(code);
    }
}

export class AnalyzerRequestError extends Error {
    public constructor(public readonly code: RequestCode) {
        super(code);
    }
}

interface Pending {
    readonly id: string;
    readonly method: Method;
    readonly document: DocumentSnapshot | undefined;
    readonly timer: NodeJS.Timeout;
    readonly resolve: (result: unknown) => void;
    readonly reject: (error: Error) => void;
}

interface Connection {
    readonly child: ChildProcessWithoutNullStreams;
    readonly closed: Promise<void>;
    readonly chunks: Buffer[];
    bytes: number;
    pending?: Pending;
    shutdownAcknowledged: boolean;
}

interface AnalysisCandidate {
    readonly snapshot: DocumentSnapshot;
    readonly frame: RequestFrame;
    readonly resolve: (result: AnalysisResult) => void;
    readonly reject: (error: unknown) => void;
}

interface RequestFrame {
    readonly id: string;
    readonly data: string;
}

/** Constructs the bundled executable path from the extension installation directory. */
export function analyzerExecutable(extensionPath: string): string {
    return join(extensionPath, "bin", "analyzer", process.platform === "win32" ? "StructureAnalyzer.exe" : "StructureAnalyzer");
}

/** Owns a single analyzer connection and coalesces waiting analysis requests. */
export class AnalyzerClient {
    private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    private connection?: Connection;
    private active?: Promise<void>;
    private candidate?: AnalysisCandidate;
    private stopping = false;
    private shutdownTask?: Promise<void>;

    public constructor(
        private readonly executable: string,
        private readonly args: readonly string[] = [],
        private readonly onFault: (code: FaultCode, recoverable: boolean) => void = () => {},
    ) {}

    /** Run the current analysis or replace the waiting analysis with this snapshot. */
    public analyze(snapshot: DocumentSnapshot): Promise<AnalysisResult> {
        if (this.stopping) {
            return Promise.reject(new AnalyzerRequestError("stopped"));
        }
        this.discardQueuedAnalysis();
        if (snapshot.text.length > documentLimit) {
            return Promise.resolve(this.limitResult(snapshot, "document-limit"));
        }
        const frame = this.encode("analyze", snapshot);
        if (Buffer.byteLength(frame.data, "utf8") > requestLimit) {
            return Promise.resolve(this.limitResult(snapshot, "request-frame-limit"));
        }
        return new Promise((resolve, reject) => {
            this.candidate = { snapshot, frame, resolve, reject };
            this.startCandidate();
        });
    }

    /** Request one edit plan for explicit user input. */
    public planEdit(request: EditRequest): Promise<EditPlan> {
        if (this.stopping || this.active !== undefined) {
            return Promise.reject(new AnalyzerRequestError(this.stopping ? "stopped" : "busy"));
        }

        const frame = this.encode("planEdit", request);
        if (Buffer.byteLength(frame.data, "utf8") > requestLimit) {
            return Promise.reject(new AnalyzerRequestError("request-frame-limit"));
        }
        return new Promise((resolve, reject) => {
            this.run("planEdit", request, frame, resolve, reject);
        });
    }

    /** Discard a queued analysis when its editor or visibility changes. */
    public discardQueuedAnalysis(): void {
        this.candidate?.reject(new AnalyzerRequestError("superseded"));
        this.candidate = undefined;
    }

    /** Wait up to one second for the shutdown acknowledgement and process exit. */
    public shutdown(): Promise<void> {
        return this.shutdownTask ??= this.stop();
    }

    private limitResult(snapshot: DocumentSnapshot, code: "document-limit" | "request-frame-limit"): AnalysisResult {
        return { uri: snapshot.uri, version: snapshot.version, status: "error", roots: [], diagnostics: [{ code, range: null }] };
    }

    private async stop(): Promise<void> {
        this.stopping = true;
        this.candidate?.reject(new AnalyzerRequestError("stopped"));
        this.candidate = undefined;
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new AnalyzerFault("shutdown-timeout")), shutdownTimeoutMs);
        });
        const graceful = async (): Promise<void> => {
            await this.active;
            const connection = this.connection;
            if (connection !== undefined) {
                await this.request(connection, "shutdown");
                await connection.closed;
            }
        };
        try {
            await Promise.race([graceful(), deadline]);
        } catch (error) {
            if (this.connection !== undefined) {
                this.fail(this.connection, error instanceof AnalyzerFault ? error.code : "invalid-response");
            }
        } finally {
            clearTimeout(timer);
        }
    }

    private startCandidate(): void {
        const candidate = this.candidate;
        if (this.stopping || this.active !== undefined || candidate === undefined) {
            return;
        }
        this.candidate = undefined;
        this.run("analyze", candidate.snapshot, candidate.frame, candidate.resolve, candidate.reject);
    }

    private run<M extends DocumentMethod>(method: M, document: DocumentSnapshot | EditRequest, frame: RequestFrame,
        resolve: (result: DocumentResults[M]) => void, reject: (error: unknown) => void): void {
        const operation = this.execute(method, document, frame).finally(() => {
            this.active = undefined;
            this.startCandidate();
        });
        this.active = operation.then(resolve, reject);
    }

    private async execute<M extends DocumentMethod>(method: M, document: DocumentSnapshot | EditRequest,
        frame: RequestFrame): Promise<DocumentResults[M]> {
        let connection = this.connection;
        if (connection === undefined) {
            connection = this.connect();
            try {
                await this.request(connection, "hello");
            } catch (error) {
                if (this.connection === connection) {
                    this.fail(connection, "invalid-response");
                    throw new AnalyzerFault("invalid-response");
                }
                throw error;
            }
        }
        // handleFrame checks the payload against the pending method before resolving.
        return await this.request(connection, method, document, frame) as DocumentResults[M];
    }

    private connect(): Connection {
        let child: ChildProcessWithoutNullStreams;
        try {
            child = spawn(this.executable, [...this.args], { shell: false, windowsHide: true, stdio: "pipe" });
        } catch {
            this.onFault("start-failed", !this.stopping);
            throw new AnalyzerFault("start-failed");
        }

        const connection: Connection = {
            child,
            closed: new Promise(resolve => child.once("close", () => resolve())),
            chunks: [],
            bytes: 0,
            shutdownAcknowledged: false,
        };
        this.connection = connection;
        child.stdout.on("data", (chunk: Buffer) => this.receive(connection, chunk));
        child.stdout.on("end", () => {
            if (connection.bytes > 0) {
                this.fail(connection, "incomplete-response-frame");
            }
        });
        child.stderr.resume();
        child.on("error", () => this.fail(connection, "start-failed"));
        child.stdin.on("error", () => this.fail(connection, "transport-failed"));
        child.stdout.on("error", () => this.fail(connection, "transport-failed"));
        child.stderr.on("error", () => this.fail(connection, "transport-failed"));
        child.once("close", code => {
            if (this.connection !== connection) {
                return;
            }
            if (connection.shutdownAcknowledged && code === 0) {
                this.connection = undefined;
            } else {
                this.fail(connection, "process-exited");
            }
        });
        return connection;
    }

    private encode(method: Method, params?: DocumentSnapshot | EditRequest): RequestFrame {
        const id = randomUUID();
        const data = JSON.stringify({ protocolVersion, requestId: id, method, params });
        return { id, data };
    }

    private request(connection: Connection, method: Method, document?: DocumentSnapshot,
        frame = this.encode(method)): Promise<unknown> {
        if (this.connection !== connection) {
            return Promise.reject(new AnalyzerFault("process-exited"));
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this.fail(connection, "timeout"), requestTimeoutMs);
            connection.pending = { id: frame.id, method, document, timer, resolve, reject };
            connection.child.stdin.write(frame.data + "\n", "utf8", error => {
                if (error) {
                    this.fail(connection, "transport-failed");
                }
            });
        });
    }

    private receive(connection: Connection, chunk: Buffer): void {
        let start = 0;
        while (start < chunk.length && this.connection === connection) {
            const lf = chunk.indexOf(10, start);
            const end = lf < 0 ? chunk.length : lf;
            const piece = chunk.subarray(start, end);
            connection.bytes += piece.length;
            const last = piece.at(-1) ?? connection.chunks.at(-1)?.at(-1);
            if (connection.bytes > responseLimit && !(connection.bytes === responseLimit + 1 && last === 13)) {
                this.fail(connection, "response-frame-limit");
                return;
            }
            if (piece.length > 0) {
                connection.chunks.push(piece);
            }
            if (lf < 0) {
                return;
            }
            const bytes = Buffer.concat(connection.chunks, connection.bytes);
            connection.chunks.length = 0;
            connection.bytes = 0;
            this.handleFrame(connection, last === 13 ? bytes.subarray(0, -1) : bytes);
            start = lf + 1;
        }
    }

    private handleFrame(connection: Connection, bytes: Buffer): void {
        let response: unknown;
        try {
            response = JSON.parse(this.decoder.decode(bytes));
        } catch {
            this.fail(connection, "invalid-response");
            return;
        }
        if (!isObject(response) || response.protocolVersion !== protocolVersion
            || typeof response.requestId !== "string" || response.requestId.length === 0 || response.requestId.length > 128
            || (Object.hasOwn(response, "result") === Object.hasOwn(response, "error"))
            || (Object.hasOwn(response, "error") && (!isObject(response.error)
                || typeof response.error.code !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(response.error.code)))) {
            this.fail(connection, "invalid-response");
            return;
        }
        const pending = connection.pending;
        if (pending === undefined || response.requestId !== pending.id) {
            return;
        }
        if (response.error !== undefined) {
            this.complete(connection, pending);
            pending.reject(new AnalyzerRequestError("request-rejected"));
            return;
        }
        const result = response.result;
        if (!isObject(result)) {
            this.fail(connection, "invalid-response");
            return;
        }
        if (pending.document !== undefined) {
            if (typeof result.uri !== "string" || !Number.isSafeInteger(result.version) || Number(result.version) < 1) {
                this.fail(connection, "invalid-response");
                return;
            }
            if (result.uri !== pending.document.uri || result.version !== pending.document.version) {
                return;
            }
        }
        if (!this.validResult(pending, result)) {
            this.fail(connection, "invalid-response");
            return;
        }
        if (pending.method === "shutdown") {
            connection.shutdownAcknowledged = true;
            connection.child.stdin.end();
        }
        this.complete(connection, pending);
        pending.resolve(result);
    }

    private validResult(pending: Pending, result: Record<string, unknown>): boolean {
        switch (pending.method) {
            case "hello": return result.protocolVersion === protocolVersion;
            case "shutdown": return Object.keys(result).length === 0;
            case "analyze": return isAnalysisResult(result, pending.document!.text.length);
            case "planEdit": return isEditPlan(result, pending.document!.text.length);
        }
    }

    private complete(connection: Connection, pending: Pending): void {
        clearTimeout(pending.timer);
        connection.pending = undefined;
    }

    private fail(connection: Connection, code: FaultCode): void {
        if (this.connection !== connection) {
            return;
        }
        this.connection = undefined;
        const error = new AnalyzerFault(code);
        const pending = connection.pending;
        if (pending !== undefined) {
            this.complete(connection, pending);
            pending.reject(error);
        }
        this.candidate?.reject(error);
        this.candidate = undefined;
        connection.child.stdin.destroy();
        connection.child.kill();
        this.onFault(code, !this.stopping);
    }
}
