import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";

interface PendingRequest {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

interface Snapshot {
    uri: string;
    version: number;
}

/** Checks that an analyzer response still belongs to the current editor snapshot. */
export function matchesSnapshot(result: unknown, current: Snapshot): boolean {
    return isRecord(result) && result.uri === current.uri && result.version === current.version;
}

/** Runs the bundled child process using one UTF-8 JSON frame per line. */
export class AnalyzerClient {
    private readonly child: ChildProcessWithoutNullStreams;
    private readonly closed: Promise<number | null>;
    private readonly pending = new Map<string, PendingRequest>();
    private failure?: Error;
    private frameParts: Buffer[] = [];
    private frameBytes = 0;

    constructor(executable: string, args: string[] = [], private readonly timeoutMs = 3000) {
        this.child = spawn(executable, args, { stdio: "pipe", shell: false, windowsHide: true });
        this.closed = new Promise((resolve) => this.child.once("close", resolve));
        this.child.stdout.on("data", (chunk: Buffer) => this.receiveChunk(chunk));
        this.child.on("error", (error) => this.fail(error));
        this.child.stdin.on("error", (error) => this.fail(error));
        this.child.on("close", (code) => this.fail(new Error(`Analyzer closed (${code})`)));
        this.child.stderr.resume();
    }

    request(method: string, params?: unknown): Promise<unknown> {
        if (this.failure) {
            return Promise.reject(this.failure);
        }

        const requestId = randomUUID();
        const frame = JSON.stringify({ protocolVersion: 1, requestId, method, params }) + "\n";
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => this.fail(new Error("Analyzer request timed out")), this.timeoutMs);
            this.pending.set(requestId, { resolve, reject, timer });
            this.child.stdin.write(frame, "utf8");
        });
    }

    async stop(): Promise<void> {
        if (this.failure) {
            return;
        }

        const timer = setTimeout(() => this.fail(new Error("Analyzer shutdown timed out")), this.timeoutMs);
        try {
            await this.request("shutdown");
            this.child.stdin.end();
            if (await this.closed !== 0) {
                throw this.failure ?? new Error("Analyzer did not stop cleanly");
            }
        } catch (error) {
            this.dispose();
            await this.closed;
            throw error;
        } finally {
            clearTimeout(timer);
        }
    }

    dispose(): void {
        this.fail(new Error("Analyzer disposed"));
    }

    private receiveChunk(chunk: Buffer): void {
        let start = 0;
        while (start < chunk.length && !this.failure) {
            const newline = chunk.indexOf(10, start);
            const end = newline < 0 ? chunk.length : newline;
            const part = chunk.subarray(start, end);
            this.frameBytes += part.length;
            if (this.frameBytes > 8 * 1024 * 1024) {
                this.fail(new Error("Oversized analyzer response"));
                return;
            }

            this.frameParts.push(part);
            if (newline < 0) {
                return;
            }

            this.receiveFrame(Buffer.concat(this.frameParts, this.frameBytes));
            this.frameParts = [];
            this.frameBytes = 0;
            start = newline + 1;
        }
    }

    private receiveFrame(frame: Buffer): void {
        try {
            const response: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(frame));
            if (!isRecord(response) || response.protocolVersion !== 1 || typeof response.requestId !== "string") {
                throw new Error("Invalid analyzer response");
            }

            const pending = this.pending.get(response.requestId);
            if (!pending) {
                throw new Error("Unexpected analyzer response ID");
            }

            const hasResult = Object.hasOwn(response, "result");
            const hasError = isRecord(response.error) && typeof response.error.code === "string";
            if (hasResult === hasError || (hasResult && Object.hasOwn(response, "error"))) {
                throw new Error("Invalid analyzer response payload");
            }

            clearTimeout(pending.timer);
            this.pending.delete(response.requestId);
            if (isRecord(response.error) && typeof response.error.code === "string") {
                pending.reject(new Error(response.error.code));
            } else {
                pending.resolve(response.result);
            }
        } catch (error) {
            this.fail(error instanceof Error ? error : new Error("Invalid analyzer output"));
        }
    }

    private fail(error: Error): void {
        if (this.failure) {
            return;
        }

        this.failure = error;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }

        this.pending.clear();
        if (this.child.exitCode === null && this.child.signalCode === null) {
            this.child.kill();
        }
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
