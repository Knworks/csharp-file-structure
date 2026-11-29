import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DocumentSnapshot } from "../../src/models/analysis";
import { AnalyzerClient } from "../../src/services/analyzerClient";
import { DocumentService } from "../../src/services/documentService";
import type { DocumentAnalysisState, SourceDocument } from "../../src/services/documentService";

const fixture = resolve(__dirname, "../fixtures/analyzerChild.js");
const source: DocumentSnapshot = {
    uri: "untitled:Private-日本𠮷", version: 1, language: "csharp", text: "class private_content {}", eol: "lf",
};

interface Observation {
    readonly method: string;
    readonly version: number;
    readonly pid: number;
    readonly time: number;
}

function child(t: TestContext, mode: string, observations = false, onTransportFault?: () => void): {
    client: AnalyzerClient;
    logs: string[];
    read: () => Observation[];
} {
    const logs: string[] = [];
    const directory = observations ? mkdtempSync(join(tmpdir(), "analyzer child # ")) : undefined;
    const file = directory === undefined ? undefined : join(directory, "observations.ndjson");
    const args = file === undefined ? [fixture, mode] : [fixture, mode, file];
    const client = new AnalyzerClient(process.execPath, args, (code, recoverable) => {
        logs.push(code);
        if (recoverable) {
            onTransportFault?.();
        }
    });
    t.after(async () => {
        await client.shutdown();
        if (file !== undefined && directory !== undefined) {
            unlinkSync(file);
            rmdirSync(directory);
        }
    });
    return {
        client,
        logs,
        read: () => readFileSync(file!, "utf8").trimEnd().split("\n").map(line => JSON.parse(line) as Observation),
    };
}

async function waitFor<T>(check: () => T | undefined, timeout = 7_000): Promise<T> {
    const end = performance.now() + timeout;
    while (performance.now() < end) {
        const value = check();
        if (value !== undefined) {
            return value;
        }
        await delay(10);
    }
    throw new Error("Expected state was not reached");
}

function sourceDocument(snapshot: DocumentSnapshot): SourceDocument {
    return { ...snapshot, path: "/draft", scheme: "untitled", languageId: snapshot.language, getText: () => snapshot.text };
}

test("G3-A: discard mismatched identity and decode split UTF-8 with CRLF", async t => {
    let recoveries = 0;
    const { client, logs } = child(t, "split", false, () => recoveries++);
    assert.deepEqual(await client.analyze(source), {
        uri: source.uri, version: 1, roots: [], diagnostics: [], status: "ok",
    });
    await client.shutdown();
    assert.deepEqual(logs, []);
    assert.equal(recoveries, 0);
});

test("G3-A: keep only one active and the latest queued analysis", async t => {
    const { client, read } = child(t, "queue", true);
    const first = client.analyze(source);
    const superseded = client.analyze({ ...source, version: 2 });
    const latest = client.analyze({ ...source, version: 3 });
    await assert.rejects(superseded, /superseded/);
    assert.equal((await first).version, 1);
    assert.equal((await latest).version, 3);
    await client.shutdown();
    assert.deepEqual(read().map(record => [record.method, record.version]), [["hello", 0], ["analyze", 1], ["analyze", 3], ["shutdown", 0]]);
});

test("G3-A: publish only the current document version and suppress hidden work", async t => {
    const { client, read } = child(t, "queue", true);
    let document = sourceDocument(source);
    const states: DocumentAnalysisState[] = [];
    const service = new DocumentService(client, () => document, state => states.push(state));
    t.after(() => service.dispose());
    service.activeEditorChanged();
    assert.equal(service.state.kind, "hidden");
    service.setVisible(true);
    document = sourceDocument({ ...source, version: 2 });
    service.documentChanged(document.uri);
    await delay(50);
    document = sourceDocument({ ...source, uri: "untitled:Switched", version: 3 });
    service.activeEditorChanged();
    const adopted = await waitFor(() => service.state.kind === "result" ? service.state : undefined);
    assert.equal(adopted.result.uri, document.uri);
    assert.equal(adopted.result.version, 3);
    service.setVisible(false);
    document = sourceDocument({ ...source, version: 4 });
    service.documentChanged(document.uri);
    await delay(230);
    assert.deepEqual(states.filter(state => state.kind === "result").map(state => state.result.version), [3]);
    assert.deepEqual(read().filter(record => record.method === "analyze").map(record => record.version), [1, 3]);
});

for (const [mode, fault] of [
    ["malformed", "invalid-response"], ["invalid-utf8", "invalid-response"], ["invalid-payload", "invalid-response"],
    ["incomplete", "incomplete-response-frame"], ["oversize", "response-frame-limit"], ["exit", "process-exited"],
] as const) {
    test(`G3-A: close the failed connection and reject pending work (${mode})`, async t => {
        const { client, logs } = child(t, mode);
        const pending = client.analyze(source);
        const queued = client.analyze({ ...source, version: 2 });
        await Promise.all([assert.rejects(pending, { message: fault }), assert.rejects(queued, { message: fault })]);
        assert.deepEqual(logs, [fault]);
    });
}

test("G3-A: wait three seconds, recover once at 500 ms with the latest snapshot and allow explicit retry", async t => {
    const { client, logs, read } = child(t, "recover", true, () => service.recoverAfterTransportFailure());
    let document = sourceDocument(source);
    const service = new DocumentService(client, () => document, () => {});
    t.after(() => service.dispose());
    const start = performance.now();
    service.setVisible(true);
    await waitFor(() => logs.length > 0 ? true : undefined);
    const timeoutObserved = performance.now();
    assert.equal(logs[0], "timeout");
    assert.ok(timeoutObserved - start >= 2_950);
    document = sourceDocument({ ...source, version: 2 });
    service.documentChanged(document.uri);
    const failure = await waitFor(() => service.state.kind === "failure" ? service.state : undefined);
    assert.equal(failure.canRetry, true);
    assert.ok(performance.now() - timeoutObserved >= 475);
    assert.deepEqual(logs, ["timeout", "invalid-response"]);
    document = sourceDocument({ ...source, version: 3 });
    service.documentChanged(document.uri);
    await delay(600);
    const beforeRetry = read().filter(record => record.method === "analyze");
    assert.deepEqual(beforeRetry.map(record => record.version), [1, 2]);
    assert.notEqual(beforeRetry[0]!.pid, beforeRetry[1]!.pid);
    assert.throws(() => process.kill(beforeRetry[0]!.pid, 0), { code: "ESRCH" });
    assert.throws(() => process.kill(beforeRetry[1]!.pid, 0), { code: "ESRCH" });
    assert.equal(service.state.kind, "failure");
    service.retry();
    const adopted = await waitFor(() => service.state.kind === "result" ? service.state : undefined);
    assert.equal(adopted.result.version, 3);
    assert.deepEqual(read().filter(record => record.method === "analyze").map(record => record.version), [1, 2, 3]);
});

test("G3-A: never resend an edit request and sanitize child stderr", async t => {
    const { client, logs, read } = child(t, "malformed", true);
    await assert.rejects(client.planEdit({ ...source, filtered: false, operation: { kind: "move", ids: ["a"], direction: "up" } }),
        /invalid-response/);
    await delay(600);
    assert.deepEqual(read().map(record => record.method), ["hello", "planEdit"]);
    assert.deepEqual(logs, ["invalid-response"]);
});

test("G3-A: recover a visible document with analysis after an edit transport fault", async t => {
    const { client, read } = child(t, "edit-fault", true, () => service.recoverAfterTransportFailure());
    let results = 0;
    const service = new DocumentService(client, () => sourceDocument(source), state => {
        if (state.kind === "result") {
            results++;
        }
    });
    t.after(() => service.dispose());
    service.setVisible(true);
    await waitFor(() => results === 1 ? true : undefined);
    await assert.rejects(client.planEdit({ ...source, filtered: false, operation: { kind: "move", ids: ["a"], direction: "up" } }),
        /invalid-response/);
    assert.equal(service.state.kind, "loading");
    await waitFor(() => results === 2 ? true : undefined);
    assert.deepEqual(read().map(record => record.method), ["hello", "analyze", "planEdit", "hello", "analyze"]);
});

test("G3-A R1: recover once after an idle exit and block after the replacement also exits", async t => {
    const faults: number[] = [];
    const { client, logs, read } = child(t, "idle-exit", true, () => {
        faults.push(Date.now());
        service.recoverAfterTransportFailure();
    });
    const applied: DocumentSnapshot["version"][] = [];
    let document = sourceDocument(source);
    const service = new DocumentService(client, () => document, state => {
        if (state.kind === "result") {
            applied.push(state.result.version);
        }
    });
    t.after(() => service.dispose());
    service.setVisible(true);
    await waitFor(() => applied.includes(1) ? true : undefined);
    await waitFor(() => faults.length === 1 ? true : undefined);
    assert.equal(service.state.kind, "loading");
    document = sourceDocument({ ...source, uri: "untitled:Latest", version: 2 });
    service.activeEditorChanged();
    const failure = await waitFor(() => service.state.kind === "failure" ? service.state : undefined);
    assert.equal(failure.canRetry, true);
    assert.deepEqual(applied, [1, 2]);
    assert.deepEqual(logs, ["process-exited", "process-exited"]);
    await delay(550);
    const analyses = read().filter(record => record.method === "analyze");
    assert.deepEqual(analyses.map(record => record.version), [1, 2]);
    assert.notEqual(analyses[0]!.pid, analyses[1]!.pid);
    assert.ok(analyses[1]!.time - faults[0]! >= 475);
    document = sourceDocument({ ...source, version: 3 });
    service.retry();
    const adopted = await waitFor(() => service.state.kind === "result" ? service.state : undefined);
    assert.equal(adopted.result.version, 3);
    assert.deepEqual(read().filter(record => record.method === "analyze").map(record => record.version), [1, 2, 3]);
});

test("G3-A R2: publish limit diagnostics and follow the next edit and editor without retry", async t => {
    const { client, logs, read } = child(t, "queue", true, () => service.recoverAfterTransportFailure());
    let document = sourceDocument({ ...source, text: " ".repeat(2 * 1024 * 1024) });
    const service = new DocumentService(client, () => document, () => {});
    t.after(() => service.dispose());
    const currentResult = () => waitFor(() => service.state.kind === "result" ? service.state.result : undefined);
    service.setVisible(true);
    assert.deepEqual(await currentResult(), {
        uri: source.uri, version: 1, status: "error", roots: [], diagnostics: [{ code: "document-limit", range: null }],
    });
    document = sourceDocument({ ...source, version: 2 });
    service.documentChanged(document.uri);
    assert.equal((await currentResult()).version, 2);

    const longUri = "untitled:" + "x".repeat(2 * 1024 * 1024);
    document = sourceDocument({ ...source, version: 3, uri: longUri });
    service.activeEditorChanged();
    const frameLimit = await currentResult();
    assert.ok(frameLimit.uri === longUri);
    assert.deepEqual([frameLimit.version, frameLimit.status, frameLimit.roots, frameLimit.diagnostics], [
        3, "error", [], [{ code: "request-frame-limit", range: null }],
    ]);
    document = sourceDocument({ ...source, version: 4, uri: "untitled:Other" });
    service.activeEditorChanged();
    const switched = await currentResult();
    assert.equal(switched.uri, document.uri);
    assert.equal(switched.version, 4);
    assert.deepEqual(read().map(record => [record.method, record.version]), [["hello", 0], ["analyze", 2], ["analyze", 4]]);
    assert.deepEqual(logs, []);
});

test("G3-A: terminate a child that acknowledges shutdown but does not exit", async t => {
    let recoveries = 0;
    const { client, logs } = child(t, "shutdown-hangs", false, () => recoveries++);
    await client.analyze(source);
    const start = performance.now();
    await client.shutdown();
    assert.ok(performance.now() - start >= 950);
    assert.deepEqual(logs, ["shutdown-timeout"]);
    assert.equal(recoveries, 0);
});
