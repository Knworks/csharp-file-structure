import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import type { DocumentSnapshot, StructureNode } from "../../src/models/analysis";
import { analyzerExecutable, AnalyzerClient } from "../../src/services/analyzerClient";
import { captureSnapshot } from "../../src/services/documentService";

const executable = analyzerExecutable(resolve(__dirname, "..", "..", ".."));
const source = (text: string, language: DocumentSnapshot["language"] = "csharp"): DocumentSnapshot => ({
    uri: "untitled:Untitled-1", version: 2, language, text, eol: text.includes("\r\n") ? "crlf" : "lf",
});

function flatten(nodes: readonly StructureNode[]): StructureNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children)]);
}

function select(text: string, node: StructureNode): string {
    return text.slice(node.selectionRange.start, node.selectionRange.end);
}

test("G1-A: select the active file type and snapshot unsaved text", () => {
    const document = {
        scheme: "file", path: "/local/NoExtension", uri: "file:///local/NoExtension",
        version: 7, languageId: "csharp", eol: "crlf" as const, getText: () => "class 編集中 {}\r\n",
    };
    assert.deepEqual(captureSnapshot(document), {
        uri: document.uri, version: 7, language: "csharp", eol: "crlf", text: "class 編集中 {}\r\n",
    });
    assert.equal(captureSnapshot({ ...document, path: "/local/Main.XaML" })?.language, "xaml");
    assert.equal(captureSnapshot({ ...document, path: "/local/Main.Cs" })?.language, "csharp");
    assert.equal(captureSnapshot({ ...document, path: "/local/Main.XML" })?.language, "xml");
    assert.equal(captureSnapshot({ ...document, scheme: "untitled", path: "/draft.txt" })?.language, "csharp");
    assert.equal(captureSnapshot({ ...document, path: "/local/Unsupported.csharp" }), undefined);
    assert.equal(captureSnapshot({ ...document, scheme: "git" }), undefined);
    assert.equal(captureSnapshot({ ...document, scheme: "vscode-remote" }), undefined);
    assert.equal(captureSnapshot(undefined), undefined);
});

test("G1-A: Roslyn C# 14 returns declarations, active regions and UTF-16 navigation", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const input = [
        'System.Console.WriteLine("𠮷");',
        '#region グループ',
        'namespace 原文;',
        'record class 記録(int X);',
        'record struct 記録値(int X);',
        'struct 値 {}',
        'interface 契約 {}',
        'enum 種類 { 一, 二 = 2 }',
        'delegate TResult 作成<T, TResult>(in T value);',
        'class 型<T> {',
        '    const int 一 = 1, 二 = 2;',
        '    int a, b;',
        '    event System.Action? E1, E2;',
        '    event System.Action E { add {} remove {} }',
        '    int P { get => field; set => field = value; }',
        '    型() {}',
        '    ~型() {}',
        '    int this[int index] => index;',
        '    public static 型<T> operator +(型<T> first, 型<T> second) => first;',
        '    public static explicit operator int(型<T> value) => 0;',
        '    #region 内側',
        '    T メソッド<U>(ref readonly T value, params U[] items) { int ローカル = 0; void Local() {} return value; }',
        '    void メソッド() {}',
        '    #endregion',
        '    #if EXTRA_DEFINED_BY_PROJECT',
        '    void Hidden() {}',
        '    #region 無効',
        '    void HiddenAgain() {}',
        '    #endregion',
        '    #else',
        '    void Active() {}',
        '    #endif',
        '}',
        '#endregion',
    ];

    // A region starting before a file-scoped namespace also has to include all namespace declarations.
    for (const [index, eol] of ["\n", "\r\n"].entries()) {
        const text = input.join(eol);
        const snapshot = { ...source(text), uri: index === 0 ? "untitled:Untitled-1" : "file:///local/NoExtension" };
        const result = await client.analyze(snapshot);
        assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
        const region = result.roots[0]!;
        assert.deepEqual(result.roots.map(node => node.name), ["グループ"]);
        assert.deepEqual(region.selectionRange, { start: text.indexOf("#region"), end: text.indexOf(eol, text.indexOf("#region")) });
        const namespace = region.children[0]!;
        assert.equal(namespace.kind, "FileScopedNamespaceDeclaration");
        assert.equal(select(text, namespace), "原文");
        assert.equal(namespace.selectionRange.start, text.indexOf("原文"));
        assert.deepEqual(namespace.children.map(node => node.kind), [
            "RecordDeclaration", "RecordStructDeclaration", "StructDeclaration", "InterfaceDeclaration",
            "EnumDeclaration", "DelegateDeclaration", "ClassDeclaration",
        ]);
        assert.deepEqual(namespace.children.slice(0, 2).map(node => node.signature), ["記録(int X)", "記録値(int X)"]);
        assert.deepEqual(namespace.children[4]!.children.map(node => [node.kind, node.name]), [
            ["EnumMemberDeclaration", "一"], ["EnumMemberDeclaration", "二"],
        ]);
        assert.equal(namespace.children[5]!.signature, "作成<T, TResult>(in T value)");
        const type = namespace.children[6]!;
        assert.deepEqual(type.children.map(node => [node.kind, node.name]), [
            ["ConstantDeclaration", "一, 二"], ["FieldDeclaration", "a, b"], ["EventFieldDeclaration", "E1, E2"],
            ["EventDeclaration", "E"], ["PropertyDeclaration", "P"], ["ConstructorDeclaration", "型"],
            ["DestructorDeclaration", "~型"], ["IndexerDeclaration", "this"], ["OperatorDeclaration", "operator +"],
            ["ConversionOperatorDeclaration", "explicit operator int"], ["Region", "内側"], ["MethodDeclaration", "Active"],
        ]);
        assert.equal(type.signature, "型<T>");
        assert.equal(type.children[4]!.declaredType, "int");
        assert.equal(type.children[7]!.signature, "this[int index]");
        assert.equal(select(text, type.children[8]!), "+");
        assert.equal(select(text, type.children[9]!), "explicit");
        const methods = type.children[10]!.children;
        assert.deepEqual(methods.map(node => node.signature), ["メソッド<U>(ref readonly T value, params U[] items)", "メソッド()"]);
        assert.equal(methods[0]!.declaredType, "T");
        assert.equal(methods[0]!.selectionRange.start, text.indexOf("メソッド"));
        assert.equal(text.slice(methods[0]!.declarationRange.start, methods[0]!.declarationRange.end), input[21]!.trim());
        assert.ok(flatten(result.roots).every(node => node.children.every(child =>
            child.declarationRange.start >= node.declarationRange.start && child.declarationRange.end <= node.declarationRange.end)));
    }
});

test("G1-A: syntax errors and crossing regions cannot produce editable nodes", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const crossing = "namespace Ns {\nclass A {\n#region Crosses\nvoid M() {}\n}\nclass B {}\n#endregion\n}";
    const crossed = await client.analyze(source(crossing));
    assert.equal(crossed.status, "partial");
    assert.deepEqual(crossed.diagnostics.map(item => item.code), ["crossing-region"]);
    assert.deepEqual(flatten(crossed.roots).map(node => [node.name, node.editRange]),
        [["Ns", null], ["A", null], ["M", null], ["B", null]]);
    const broken = await client.analyze(source("class A { void M() {"));
    assert.equal(broken.status, "partial");
    assert.ok(broken.diagnostics.some(item => item.code === "CS1513"));
    assert.ok(flatten(broken.roots).every(node => node.editRange === null));
});

test("G2-A: real XML tags, expanded names and identifier priority across BOM and EOL variants", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const start = '<ui:Main xmlns:ui="urn:ui" xmlns:q="http://schemas.microsoft.com/winfx/2006/xaml" q:Key="key" q:Class="class" Name="plain" q:Name="日本𠮷 &amp; >">';
    const child = '<ui:Child q:Class="type" q:Key="key" Name="name" xml:id="xml-id" id="plain-id"/>';
    const mixed = "<Leaf>日本𠮷<![CDATA[<NotAnElement/>]]><Inner value='>'/></Leaf>";
    const end = "</ui:Main>";
    for (const lineBreak of ["\r", "\n", "\r\n"]) {
        for (const bom of ["", "\uFEFF"]) {
            const text = bom + start + lineBreak + child + mixed + lineBreak + end;
            const result = await client.analyze(source(text, "xaml"));
            assert.equal(result.status, "ok", JSON.stringify(result.diagnostics));
            const root = result.roots[0]!;
            assert.equal(root.name, "ui:Main");
            assert.equal(root.namespaceUri, "urn:ui");
            assert.equal(root.identifier, "日本𠮷 & >");
            assert.deepEqual(root.startTagRange, { start: bom.length, end: bom.length + start.length });
            assert.deepEqual(root.endTagRange, { start: text.length - end.length, end: text.length });
            assert.deepEqual(root.declarationRange, { start: bom.length, end: text.length });
            assert.deepEqual(root.attributes?.find(attribute => attribute.name === "q:Name"), {
                name: "q:Name", localName: "Name", namespaceUri: "http://schemas.microsoft.com/winfx/2006/xaml", value: "日本𠮷 & >",
            });
            assert.deepEqual(root.children.map(node => node.name), ["ui:Child", "Leaf"]);
            const [empty, leaf] = root.children as readonly [StructureNode, StructureNode];
            const childStart = bom.length + start.length + lineBreak.length;
            assert.equal(empty.identifier, "key");
            assert.deepEqual(empty.startTagRange, { start: childStart, end: childStart + child.length });
            assert.equal(empty.endTagRange, null);
            assert.equal(select(text, empty), "ui:Child");
            const inner = leaf.children[0]!;
            assert.equal(inner.selectionRange.start, text.indexOf("<Inner") + 1);
            assert.equal(text.slice(inner.declarationRange.start, inner.declarationRange.end), "<Inner value='>'/>");
            assert.equal((await client.analyze(source(text, "xml"))).roots[0]!.children[0]!.identifier, "xml-id");
        }
    }
    for (const text of ["<root><child></root>", '<!DOCTYPE root [<!ENTITY x "example">]><root>&x;</root>', ""]) {
        const result = await client.analyze(source(text, "xml"));
        assert.deepEqual([result.status, result.roots, result.diagnostics], ["error", [], [{ code: "invalid-xml-or-dtd", range: null }]]);
    }
});

test("G3-A: real analyzer validates v1 requests and handles CRLF through shutdown", async () => {
    const child = spawn(executable, [], { shell: false, stdio: "pipe" });
    const closed = once(child, "close");
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const snapshot = source("class A {}");
    const requests = [
        { requestId: "early", method: "analyze", params: snapshot },
        { requestId: "wrong-protocol", protocolVersion: 2, method: "hello" },
        { requestId: "hello", method: "hello" },
        { requestId: "bad-version", method: "analyze", params: { ...snapshot, version: 0 } },
        { requestId: "bad-uri", method: "analyze", params: { ...snapshot, uri: "vscode-remote://private/SECRET" } },
        { requestId: "x".repeat(129), method: "analyze", params: snapshot },
        { requestId: "unknown", method: "other" },
        { requestId: "edit", method: "planEdit", params: { ...snapshot, filtered: false, operation: { kind: "move", ids: ["a"], direction: "up" } } },
        { requestId: "bad-edit", method: "planEdit", params: { ...snapshot, filtered: true, operation: { kind: "unwrapRegion", ids: ["a", "b"] } } },
        { requestId: "document-over-limit", method: "analyze", params: { ...snapshot, text: " ".repeat(262_145) } },
        { requestId: "shutdown", method: "shutdown" },
    ].map(request => JSON.stringify({ protocolVersion: 1, ...request }));
    child.stdin.end("{bad json\r\n" + requests.join("\r\n") + "\r\n", "utf8");
    assert.deepEqual(await closed, [0, null]);
    assert.equal(errors, "");
    const responses = output.trimEnd().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(responses.map(response => [response.protocolVersion, response.requestId, response.error?.code]), [
        [1, null, "invalid-request"], [1, "early", "handshake-required"], [1, "wrong-protocol", "unsupported-version"],
        [1, "hello", undefined], [1, "bad-version", "invalid-request"], [1, "bad-uri", "invalid-request"],
        [1, null, "invalid-request"], [1, "unknown", "unknown-method"], [1, "edit", undefined],
        [1, "bad-edit", "invalid-request"], [1, "document-over-limit", undefined], [1, "shutdown", undefined],
    ]);
    assert.deepEqual(responses[3]?.result, { protocolVersion: 1 });
    assert.deepEqual(responses[8]?.result, {
        uri: snapshot.uri, version: snapshot.version, replacements: [], warnings: [], rejectionReason: "edit-not-implemented",
    });
    assert.deepEqual(responses[10]?.result, {
        uri: snapshot.uri, version: snapshot.version, status: "error", roots: [],
        diagnostics: [{ code: "document-limit", range: null }],
    });
    assert.deepEqual(responses[11]?.result, {});
    assert.ok(!output.includes("SECRET"));
});

test("G3-A: document, depth, node, selection and XSD boundary values", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const large = "<r/>" + " ".repeat(262_144 - 4);
    for (const [text, code] of [
        [large, "document-limit"],
        ["<r>".repeat(64) + "</r>".repeat(64), "depth-limit"],
        ["<r>" + "<x/>".repeat(9_999) + "</r>", "node-limit"],
    ] as const) {
        const result = await client.analyze(source(text, "xml"));
        assert.equal(result.status, "ok");
        const over = code === "depth-limit" ? "<r>" + text + "</r>"
            : code === "node-limit" ? text.replace("</r>", "<x/></r>") : text + " ";
        const rejected = await client.analyze(source(over, "xml"));
        assert.deepEqual([rejected.status, rejected.roots, rejected.diagnostics[0]?.code], ["error", [], code]);
    }
    const edit = {
        ...source("<r/>", "xml"), filtered: false, xsdText: "x".repeat(32_768),
        operation: { kind: "move", direction: "up", ids: Array.from({ length: 128 }, (_, index) => String(index)) },
    } as const;
    assert.equal((await client.planEdit(edit)).rejectionReason, "edit-not-implemented");
    await assert.rejects(client.planEdit({ ...edit, xsdText: edit.xsdText + "x" }), /request-rejected/);
    await assert.rejects(client.planEdit({ ...edit, operation: { ...edit.operation, ids: [...edit.operation.ids, "128"] } }),
        /request-rejected/);
});

test("G3-A: real analyzer closes on overlong and incomplete request frames", async () => {
    for (const [frame, code] of [
        [" ".repeat(2 * 1024 * 1024 + 1), "request-frame-limit"],
        ['{"requestId":"private"', "incomplete-request-frame"],
    ]) {
        const child = spawn(executable, [], { shell: false, stdio: "pipe" });
        const closed = once(child, "close");
        let output = "";
        let errors = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
        child.stdin.on("error", error => {
            assert.equal((error as NodeJS.ErrnoException).code, "EPIPE");
        });
        child.stdin.end(frame);
        assert.deepEqual(await closed, [1, null]);
        assert.equal(output, "");
        assert.equal(errors.trim(), code);
    }
});

test("G3-A: accept an exact-size CRLF request and stop without writing a partial oversized response", async () => {
    const child = spawn(executable, [], { shell: false, stdio: "pipe" });
    const closed = once(child, "close");
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const hello = JSON.stringify({ protocolVersion: 1, requestId: "limit", method: "hello" });
    const request = JSON.stringify({
        protocolVersion: 1, requestId: "large", method: "analyze",
        params: source('<r xmlns="urn:' + "x".repeat(8_192) + '">' + "<x/>".repeat(1_024) + "</r>", "xml"),
    });
    child.stdin.end(hello.padEnd(2 * 1024 * 1024, " ") + "\r\n" + request + "\n");
    assert.deepEqual(await closed, [1, null]);
    assert.deepEqual(output.trimEnd().split("\n").map(line => JSON.parse(line)), [
        { protocolVersion: 1, requestId: "limit", result: { protocolVersion: 1 } },
    ]);
    assert.equal(errors.trim(), "response-frame-limit");
});
