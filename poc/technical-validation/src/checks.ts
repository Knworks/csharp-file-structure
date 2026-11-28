import { deepStrictEqual as equal, match, ok, rejects } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { AnalyzerClient, matchesSnapshot } from "./client";

interface Range {
    start: number;
    end: number;
}

interface StructureNode {
    id: string;
    name: string;
    kind: string;
    range: Range;
    editRange: Range | null;
    namespaceUri: string | null;
    attributes: Record<string, string> | null;
    children: StructureNode[];
}

interface Analysis {
    uri: string;
    version: number;
    roots: StructureNode[];
    diagnostics: string[];
}

interface EditResult {
    plan: { replacement: { range: Range; text: string } | null; rejectionReason: string | null; warning: string | null };
}

const executable = process.env.POC_ANALYZER;
if (!executable) {
    throw new Error("Set POC_ANALYZER to the analyzer executable or the dotnet executable");
}
const args = process.env.POC_ANALYZER_DLL ? [process.env.POC_ANALYZER_DLL] : [];
const analyzer = executable;
const snapshot = { uri: "untitled:未保存.cs", version: 17 };
const lines = (...source: string[]) => source.join("\r\n");

async function withAnalyzer(run: (client: AnalyzerClient) => Promise<void>): Promise<void> {
    const client = new AnalyzerClient(analyzer, args, 8000);
    try {
        await run(client);
        await client.stop();
    } finally {
        client.dispose();
    }
}

async function analyze(client: AnalyzerClient, language: string, text: string): Promise<Analysis> {
    const result = await client.request("analyze", { ...snapshot, language, text });
    ok(matchesSnapshot(result, snapshot));
    return result as Analysis;
}

async function move(client: AnalyzerClient, language: string, text: string, nodes: StructureNode[], direction = "down", filtered = false) {
    const result = await client.request("planEdit", { ...snapshot, language, text, ids: nodes.map((node) => node.id), direction, filtered });
    ok(matchesSnapshot(result, snapshot));
    return (result as EditResult).plan;
}

function assertSwap(text: string, plan: EditResult["plan"], expected: string): void {
    ok(plan.replacement, plan.rejectionReason ?? "missing replacement");
    equal(plan.warning, "order-may-change-semantics");
    const { range, text: replacement } = plan.replacement;
    equal(text.slice(0, range.start) + replacement + text.slice(range.end), expected);
}

const firstMethod = lines("    // 日本語 😀", "    /// <summary>Keep with A.</summary>", "    [System.Obsolete]", "    void A() {} // trailing");
const region = lines("    #region 外側", "    void B() {}", "    #region 内側", "    void C() {}", "    #endregion", "    #endregion");
const lastMethod = "    void D() {}";

test("POC-01: Roslyn nesting, CRLF, UTF-16 ranges, C# 14 and literal directives", async () => {
    await withAnalyzer(async (client) => {
        const source = lines("namespace N;", "partial class K", "{", firstMethod, region, "}");
        const result = await analyze(client, "csharp", source);
        equal(result.diagnostics, []);
        const klass = result.roots[0].children[0];
        equal([result.roots[0].name, klass.name], ["N", "K"]);
        equal(klass.children.map((node) => node.name), ["A", "外側"]);
        const outer = klass.children[1];
        const inner = outer.children[1];
        equal(outer.children.map((node) => node.name), ["B", "内側"]);
        equal(inner.children.map((node) => node.name), ["C"]);
        equal(outer.range.start, source.indexOf("#region 外側"));
        equal(source.slice(outer.range.start, outer.range.end), region.trimStart());
        const method = klass.children[0];
        equal(source.slice(method.range.start, method.range.end), lines("[System.Obsolete]", "    void A() {}"));
        ok(method.editRange);
        equal(source.slice(method.editRange.start, method.editRange.end), firstMethod);

        const modern = lines("class C", "{", "    string P { get; set => field = value.Trim(); }",
            '    string Raw = """', "       #region not-a-directive", '       """;', "}");
        const modernResult = await analyze(client, "csharp", modern);
        equal(modernResult.diagnostics, []);
        equal(modernResult.roots[0].children.map((node) => [node.kind, node.name]),
            [["PropertyDeclaration", "P"], ["FieldDeclaration", "Raw"]]);
    });
});

test("POC-01: inactive code, incomplete syntax and crossing ranges are distinguished", async () => {
    await withAnalyzer(async (client) => {
        const conditional = "class C {\n#if NEVER\nvoid Hidden() {}\n#else\nvoid Enabled() {}\n#endif\n}";
        const result = await analyze(client, "csharp", conditional);
        equal(result.roots[0].children.map((node) => node.name), ["Enabled"]);
        ok((await analyze(client, "csharp", "class C { void M(")).diagnostics.length);
        const crossing = await analyze(client, "csharp", "class C {\n#region Crossing\nvoid A() {}\n}\n#endregion");
        ok(crossing.diagnostics.includes("crossing-region"));
        equal(crossing.roots[0].children.map((node) => node.name), ["A"]);
    });
});

test("POC-02: complete Region and attributed method move with original trivia in both directions", async () => {
    await withAnalyzer(async (client) => {
        const source = lines("class K", "{", firstMethod, "", region, lastMethod, "}");
        const children = (await analyze(client, "csharp", source)).roots[0].children;
        const swapped = lines("class K", "{", region, "", firstMethod, lastMethod, "}");
        assertSwap(source, await move(client, "csharp", source, [children[0]]), swapped);
        assertSwap(source, await move(client, "csharp", source, [children[1]], "up"), swapped);
        assertSwap(source, await move(client, "csharp", source, [children[1], children[0]]),
            lines("class K", "{", lastMethod, firstMethod, "", region, "}"));
        equal((await move(client, "csharp", source, [children[1], children[0]], "down", true)).rejectionReason,
            "invalid-selection-or-filter");
        equal((await move(client, "csharp", source, [children[0], children[2]])).rejectionReason, "non-contiguous");
        equal((await move(client, "csharp", source, [children[0], children[1].children[0]])).rejectionReason, "different-parent-or-root");
    });
});

test("POC-02: reject directives, detached comments, fields, unclear one-line ranges and invalid syntax", async () => {
    await withAnalyzer(async (client) => {
        const cases = [
            ["class C {\n#if true\nvoid A() {}\nvoid B() {}\n#endif\n}", "non-region-directive"],
            ["class C {\n#pragma warning disable\nvoid A() {}\nvoid B() {}\n}", "non-region-directive"],
            ["class C {\nvoid A() {}\n// detached\n\nvoid B() {}\n}", "ambiguous-edit-range"],
            ["class C {\nint A = 1;\nint B = 2;\n}", "unsupported-csharp-unit"],
            ["class C { void A() {} void B() {} }", "ambiguous-edit-range"],
            ["class C {\n// Could belong to the full Region\n#region R\nvoid A() {}\n#endregion\nvoid B() {}\n}", "ambiguous-edit-range"],
            ["class C {\nvoid A() {}\nvoid B(\n}", "invalid-source"],
        ];
        for (const [source, reason] of cases) {
            const first = (await analyze(client, "csharp", source)).roots[0].children[0];
            const plan = await move(client, "csharp", source, [first]);
            equal([plan.rejectionReason, plan.replacement], [reason, null], source);
        }
    });
});

const button = "<w:Button x:Name='日本語' ToolTip=\"a > b &amp; 😀\" />";
const panel = "<w:Border><w:Label /></w:Border >";
const xmlOpen = '<w:Grid xmlns:w="urn:controls" xmlns:x="urn:xaml">';

test("POC-03: XML/XAML tag ranges, original attributes and nested children survive moves", async () => {
    await withAnalyzer(async (client) => {
        for (const [language, source, expected] of [
            ["xaml", lines('<?xml version="1.0"?>', xmlOpen, button, panel, "</w:Grid>"),
                lines('<?xml version="1.0"?>', xmlOpen, panel, button, "</w:Grid>")],
            ["xml", "\uFEFF" + xmlOpen + button + panel + "</w:Grid>", "\uFEFF" + xmlOpen + panel + button + "</w:Grid>"],
            ["xml", xmlOpen + button + "\r" + panel + "</w:Grid>", xmlOpen + panel + "\r" + button + "</w:Grid>"],
            ["xml", "<!--a\u2028b-->" + xmlOpen + button + panel + "</w:Grid>", "<!--a\u2028b-->" + xmlOpen + panel + button + "</w:Grid>"],
        ]) {
            const result = await analyze(client, language, source);
            equal(result.diagnostics, []);
            const root = result.roots[0];
            const [first, second] = root.children;
            equal(first.namespaceUri, "urn:controls");
            equal(first.attributes, { "x:Name": "日本語", ToolTip: "a > b & 😀" });
            equal(source.slice(first.range.start, first.range.end), button);
            equal(source.slice(second.range.start, second.range.end), panel);
            equal(source.slice(second.children[0].range.start, second.children[0].range.end), "<w:Label />");
            assertSwap(source, await move(client, language, source, [first]), expected);
            equal((await move(client, language, source, [root])).rejectionReason, "different-parent-or-root");
        }
    });
});

test("POC-03: reject mixed text, whitespace semantics, CDATA, ambiguous gaps, resources, DTD and broken XML", async () => {
    await withAnalyzer(async (client) => {
        for (const [language, source, reason] of [
            ["xml", "<R><A />word<B /></R>", "mixed-content"],
            ["xml", "<R><A /><![CDATA[<tag>]]><B /></R>", "mixed-content"],
            ["xml", '<R xml:space="preserve"><A /> <B /></R>', "xml-space"],
            ["xml", "<R><A /><!-- possible attachment --><B /></R>", "xml-sibling-trivia"],
            ["xml", "<R><A /><?instruction value?><B /></R>", "xml-sibling-trivia"],
            ["xml", "<R><!-- before group --><A /><B /></R>", "xml-sibling-trivia"],
            ["xaml", "<ResourceDictionary><A /><B /></ResourceDictionary>", "xaml-resource-order"],
            ["xaml", "<Grid.Resources><List><A /><B /></List></Grid.Resources>", "xaml-resource-order"],
        ]) {
            const root = (await analyze(client, language, source)).roots[0];
            const [first] = root.children.length === 1 ? root.children[0].children : root.children;
            const plan = await move(client, language, source, [first]);
            equal([plan.rejectionReason, plan.replacement], [reason, null], source);
        }
        for (const invalid of ["<R><A></R>", '<!DOCTYPE R [<!ENTITY word "safe">]><R>&word;</R>']) {
            const result = await analyze(client, "xml", invalid);
            equal(result.diagnostics, ["invalid-xml-or-dtd"]);
            equal(result.roots, []);
        }
    });
});

test("POC-04: native child rounds trips UTF-8, correlates outstanding requests, rejects stale snapshots and bad params", async () => {
    await withAnalyzer(async (client) => {
        const hello = await client.request("hello");
        ok(typeof hello === "object" && hello);
        match(JSON.stringify(hello), /\.NET 10\./);
        const [left, right] = await Promise.all([
            analyze(client, "csharp", "class 日本語 {\n void A() {}\n}"),
            analyze(client, "xml", "<別名 title='😀'/>"),
        ]);
        equal([left.roots[0].name, right.roots[0].name, right.roots[0].attributes?.title], ["日本語", "別名", "😀"]);
        equal(matchesSnapshot(left, { ...snapshot, version: 18 }), false);
        equal(matchesSnapshot(left, { ...snapshot, uri: "untitled:another.cs" }), false);
        await rejects(client.request("analyze", { ...snapshot, language: "xml", text: "x".repeat(262145) }), /invalid-params/);
        await rejects(client.request("missing"), /unknown-method/);
        await client.request("hello");
    });
});

test("POC-04: analyzer frames have no logs on stdout and reject oversized or partial frames", () => {
    const inbound = [
        "{",
        '{"protocolVersion":2,"requestId":"mismatch","method":"hello"}',
        '{"protocolVersion":1,"requestId":"valid","method":"shutdown"}',
    ].join("\n") + "\n";
    const result = spawnSync(analyzer, args, { input: inbound, encoding: "utf8", timeout: 8000 });
    equal([result.status, result.stderr], [0, ""]);
    const responses = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    equal(responses.map(({ requestId, error }) => [requestId, error?.code]), [
        [null, "invalid-json-or-utf8"], ["mismatch", "protocol-version"], ["valid", undefined],
    ]);
    for (const input of ["partial frame", "x".repeat(2 * 1024 * 1024 + 1) + "\n"]) {
        const broken = spawnSync(analyzer, args, { input, encoding: "utf8", timeout: 8000 });
        equal([broken.status, broken.stdout], [2, ""]);
        match(broken.stderr, /incomplete-or-oversize-frame/);
    }
});

test("POC-04: responses can arrive out of order and in fragmented UTF-8 chunks", async () => {
    const script = `
        const lines = require('node:readline').createInterface({input: process.stdin});
        const requests = [];
        lines.on('line', (line) => {
            const request = JSON.parse(line);
            requests.push(request);
            if (requests.length !== 2) return;
            const response = ({requestId, method}) => JSON.stringify({protocolVersion: 1, requestId, result: method + '😀'}) + '\\n';
            const bytes = Buffer.from(response(requests[1]) + response(requests[0]));
            const split = bytes.indexOf(Buffer.from('😀')) + 1;
            process.stdout.write(bytes.subarray(0, split), () => setTimeout(() => process.stdout.write(bytes.subarray(split)), 20));
        });`;
    const fake = new AnalyzerClient(process.execPath, ["-e", script]);
    try {
        equal(await Promise.all([fake.request("first"), fake.request("second")]), ["first😀", "second😀"]);
    } finally {
        fake.dispose();
    }
});

test("POC-04: client fails pending requests on invalid response, unexpected ID, exit and timeout", async () => {
    for (const [script, reason, timeout] of [
        ["process.stdin.once('data',()=>process.stdout.write('not json\\n'))", /JSON|Unexpected token/, 3000],
        ["process.stdin.once('data',()=>console.log(JSON.stringify({protocolVersion:1,requestId:'wrong',result:1})))", /response ID/, 3000],
        ["process.stdin.once('data',()=>process.exit(23))", /closed \(23\)/, 3000],
        ["setInterval(()=>{},1000)", /timed out/, 150],
    ] as const) {
        const fake = new AnalyzerClient(process.execPath, ["-e", script], timeout);
        try {
            await Promise.all([rejects(fake.request("first"), reason), rejects(fake.request("second"), reason)]);
        } finally {
            fake.dispose();
        }
    }

    // EOF without a partial frame also closes the actual analyzer cleanly.
    const child = spawn(analyzer, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    const closed = once(child, "close");
    child.stdin.end();
    equal(await closed, [0, null]);
});
