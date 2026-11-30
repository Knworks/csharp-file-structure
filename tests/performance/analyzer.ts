import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AnalysisResult, DocumentSnapshot, SourceLanguage } from "../../src/models/analysis";

const children = 5_000;
const repetitions = 20;

/** Builds the fixed G5 fixtures with one root and 5,000 children. */
export function fixture(language: SourceLanguage): string {
    const makeChildren = (generate: (index: number) => string): string =>
        Array.from({ length: children }, (_, index) => generate(index)).join("");
    switch (language) {
        case "csharp": return "class C {\n" + makeChildren(index => `    void M${index}() {}\n`) + "}";
        case "xml": return "<root>" + makeChildren(index => `<item id="${index}" />`) + "</root>";
        case "xaml": return '<Grid xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">' +
            makeChildren(index => `<Button x:Name="M${index}" />`) + "</Grid>";
    }
}

/** Measures one warm-up and 20 retained runs. */
export async function sample(measure: (index: number) => Promise<number>) {
    await measure(0);
    const values: number[] = [];
    for (let index = 1; index <= repetitions; index++) {
        values.push(await measure(index));
    }
    return { samples: values, p95Ms: [...values].sort((left, right) => left - right)[18]! };
}

/** Reports the OS peak for a specific Windows process in bytes. */
export function peakWorkingSet(pid: number): number {
    const powershell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
    const measured = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-Process -Id ${pid} -ErrorAction Stop).PeakWorkingSet64`],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    const bytes = Number(measured.trim());
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0);
    return bytes;
}

/** Measures raw IPC on the Release apphost, independently of the Webview measurements. */
export async function measureAnalyzer(executable: string) {
    let peakBytes = 0;
    const cold = await sample(async () => {
        const start = performance.now();
        const connection = launch(executable);
        try {
            const response = await connection.request("hello");
            const elapsed = performance.now() - start;
            assert.deepEqual(response, { protocolVersion: 1 });
            peakBytes = Math.max(peakBytes, peakWorkingSet(connection.pid));
            return elapsed;
        } finally {
            await connection.close();
        }
    });
    const connection = launch(executable);
    try {
        await connection.request("hello");
        const warm = [];
        for (const language of ["csharp", "xml", "xaml"] as const) {
            const text = fixture(language);
            const measured = await sample(async index => {
                const version = index + 1;
                const document = { uri: `untitled:g5.${language}`, version, language, text, eol: "lf" } satisfies DocumentSnapshot;
                const start = performance.now();
                const result = await connection.request("analyze", document) as AnalysisResult;
                const elapsed = performance.now() - start;
                assert.deepEqual([result.uri, result.version, result.status, result.diagnostics], [document.uri, version, "ok", []]);
                assert.deepEqual(result.roots.map(root => root.children.length), [children]);
                return elapsed;
            });
            warm.push({ language, nodes: children + 1, utf16: text.length, ...measured });
        }
        peakBytes = Math.max(peakBytes, peakWorkingSet(connection.pid));
        return { cold, warm, peakBytes };
    } finally {
        await connection.close();
    }
}

function launch(executable: string) {
    const child = spawn(executable, [], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    const closed = once(child, "close");
    // Observe spawn failure even if the first request is still awaiting stdout.
    void closed.catch(() => {});
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const frames = lines[Symbol.asyncIterator]();
    let sequence = 0;
    async function request(method: string, params?: DocumentSnapshot): Promise<unknown> {
        const requestId = String(++sequence);
        const timeout = setTimeout(() => child.kill(), 10_000);
        try {
            await new Promise<void>((resolve, reject) => child.stdin.write(
                JSON.stringify({ protocolVersion: 1, requestId, method, params }) + "\n",
                error => error ? reject(error) : resolve(),
            ));
            const message = await frames.next();
            assert.ok(!message.done, `${method} received no response`);
            const response = JSON.parse(message.value);
            assert.equal(response.requestId, requestId);
            assert.equal(response.protocolVersion, 1);
            assert.equal(response.error, undefined);
            return response.result;
        } finally {
            clearTimeout(timeout);
        }
    }
    child.stdin.on("error", () => {});
    return {
        get pid() {
            assert.ok(child.pid);
            return child.pid;
        },
        request,
        async close() {
            const timeout = setTimeout(() => child.kill(), 10_000);
            try {
                assert.deepEqual(await request("shutdown"), {});
                child.stdin.end();
                assert.deepEqual(await closed, [0, null]);
            } finally {
                clearTimeout(timeout);
                lines.close();
                if (child.exitCode === null) {
                    child.kill();
                }
            }
        },
    };
}
