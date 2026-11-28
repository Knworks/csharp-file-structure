import { deepStrictEqual, ok, rejects } from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { AnalyzerClient, matchesSnapshot } from "./client";

const maxDocument = 256 * 1024;
const sampleCount = 20;

async function runBenchmarks(): Promise<void> {
    const executable = process.env.POC_ANALYZER;
    ok(executable, "Set POC_ANALYZER to the self-contained analyzer");
    const args = process.env.POC_ANALYZER_DLL ? [process.env.POC_ANALYZER_DLL] : [];
    const cold: number[] = [];
    for (let index = 0; index < sampleCount; index++) {
        const start = performance.now();
        const client = new AnalyzerClient(executable, args, 8000);
        try {
            await client.request("hello");
            cold.push(performance.now() - start);
            await client.stop();
        } finally {
            client.dispose();
        }
    }

    const cases = [
        { language: "csharp", count: 5000, source: "class C {\n"
            + Array.from({ length: 5000 }, (_, index) => `    void M${index}() {}\n`).join("") + "}" },
        { language: "xml", count: 5000, source: "<root>"
            + Array.from({ length: 5000 }, (_, index) => `<item id="${index}" />`).join("") + "</root>" },
    ];
    const client = new AnalyzerClient(executable, args, 8000);
    try {
        await client.request("hello");
        console.log(JSON.stringify({ stage: "spawn-to-hello", samples: cold.length, p95Ms: p95(cold) }));
        for (const fixture of cases) {
            const snapshot = { uri: "untitled:readiness", version: 1, language: fixture.language, text: fixture.source };
            const samples: number[] = [];
            for (let index = 0; index <= sampleCount; index++) {
                const start = performance.now();
                const result = await client.request("analyze", snapshot);
                const elapsed = performance.now() - start;
                assertAnalysis(result, snapshot, fixture.count);
                if (index > 0) {
                    samples.push(elapsed);
                }
            }

            console.log(JSON.stringify({
                stage: "analyze", language: fixture.language, samples: samples.length, length: fixture.source.length,
                nodes: fixture.count + 1, p95Ms: p95(samples),
            }));
        }

        const prefix = '<r><!--';
        const suffix = '--></r>';
        const text = prefix + 'x'.repeat(maxDocument - prefix.length - suffix.length) + suffix;
        const boundary = { uri: "untitled:limit.xml", version: 2, language: "xml", text };
        assertAnalysis(await client.request("analyze", boundary), boundary, 0);
        await rejects(client.request("analyze", { ...boundary, text: text + " " }), /invalid-params/);
        console.log(JSON.stringify({ stage: "document-limit", accepted: text.length, rejected: text.length + 1 }));
        await client.stop();
    } finally {
        client.dispose();
    }
}

function p95(samples: number[]): number {
    const ordered = [...samples].sort((left, right) => left - right);
    return Math.round(ordered[Math.ceil(ordered.length * 0.95) - 1]);
}

function assertAnalysis(result: unknown, snapshot: { uri: string; version: number }, children: number): void {
    ok(matchesSnapshot(result, snapshot));
    const analysis = result as { diagnostics: unknown[]; roots: { children: unknown[] }[] };
    deepStrictEqual(analysis.diagnostics, []);
    deepStrictEqual(analysis.roots.map((root) => root.children.length), [children]);
}

void runBenchmarks().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
});
