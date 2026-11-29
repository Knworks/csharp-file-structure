import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import type { DocumentSnapshot } from "../../src/models/analysis";

interface Request {
    requestId: string;
    method: string;
    params?: DocumentSnapshot;
}

const mode = process.argv[2];
const observations = process.argv[3];
const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });

function observe(method: string, version: number): void {
    if (observations !== undefined) {
        appendFileSync(observations, JSON.stringify({ method, version, pid: process.pid, time: Date.now() }) + "\n");
    }
}

function frame(id: string, result: unknown): string {
    return JSON.stringify({ protocolVersion: 1, requestId: id, result }) + "\n";
}

reader.on("line", (line: string) => {
    const request = JSON.parse(line) as Request;
    const { method, requestId } = request;
    const params = request.params;
    observe(method, params?.version ?? 0);
    if (method === "hello") {
        process.stdout.write(frame(requestId, { protocolVersion: 1 }));
        return;
    }
    if (method === "shutdown") {
        process.stdout.write(frame(requestId, {}), () => {
            if (mode !== "shutdown-hangs") {
                reader.close();
                process.stdin.pause();
            } else {
                setInterval(() => {}, 10_000);
            }
        });
        return;
    }
    if (params === undefined) {
        process.exit(1);
    }
    const { uri, version } = params;
    const result = { uri, version, status: "ok", roots: [], diagnostics: [] };
    switch (mode) {
        case "split":
            process.stdout.write(frame("stale", result));
            process.stdout.write(frame(requestId, { ...result, uri: uri + "-stale" }));
            process.stdout.write(frame(requestId, { ...result, version: version + 1 }));
            {
                const valid = Buffer.from(frame(requestId, result).replace(/\n$/, "\r\n"));
                const split = valid.indexOf(Buffer.from("𠮷")) + 1;
                process.stdout.write(valid.subarray(0, split));
                setTimeout(() => process.stdout.write(valid.subarray(split)), 30);
            }
            break;
        case "malformed":
            process.stderr.write(`private-content ${uri} E:/private/path\n`);
            process.stdout.write("{private-content\n");
            break;
        case "invalid-utf8":
            process.stdout.write(Buffer.from([0xc0, 0xaf, 10]));
            break;
        case "invalid-payload":
            process.stdout.write(frame(requestId, { ...result, roots: ["invalid"] }));
            break;
        case "incomplete":
            process.stdout.write('{"private-content":', () => process.exit(0));
            break;
        case "oversize":
            process.stdout.write(Buffer.alloc(8 * 1024 * 1024 + 1, 32));
            break;
        case "exit":
            process.exit(65);
            break;
        case "no-response":
            break;
        case "recover":
            if (version >= 3) {
                process.stdout.write(frame(requestId, result));
            } else if (version >= 2) {
                process.stdout.write("bad\n");
            }
            break;
        case "edit-fault":
            process.stdout.write(method === "planEdit" ? "bad\n" : frame(requestId, result));
            break;
        case "idle-exit":
            process.stdout.write(frame(requestId, result), () => {
                if (version < 3) {
                    setTimeout(() => process.exit(65), 150);
                }
            });
            break;
        case "queue":
            setTimeout(() => process.stdout.write(frame(requestId, result)), version === 1 ? 650 : 0);
            break;
        default:
            process.stdout.write(frame(requestId, result));
    }
});
