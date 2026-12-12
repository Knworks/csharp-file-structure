import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { test } from "node:test";
import type { DocumentSnapshot, EditRequest, StructureNode } from "../../src/models/analysis";
import { analyzerExecutable, AnalyzerClient } from "../../src/services/analyzerClient";
import { captureSnapshot } from "../../src/services/documentService";
import { serializeStructure } from "../../src/services/structureExport";
import { filterTree } from "../../src/services/structureTree";

const executable = analyzerExecutable(resolve(__dirname, "..", "..", ".."));
const source = (text: string, language: DocumentSnapshot["language"] = "csharp"): DocumentSnapshot => ({
    uri: "untitled:Untitled-1", version: 2, language, text, eol: text.includes("\r\n") ? "crlf" : "lf",
});

function flatten(nodes: readonly StructureNode[]): StructureNode[] {
    return nodes.flatMap(node => [node, ...flatten(node.children)]);
}

test("G3-E R1: actual Roslyn types and signatures retain syntax without embedded comments in all formats", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const analyzed = await client.analyze(source([
        "class Demo {",
        "    List</* return-comment */(int Left, T? Right)[]> Transform<T, /* generic-comment */U>(",
        "        ref Dictionary<string, // parameter-comment",
        "            U?[]> values) => throw null;",
        "}",
    ].join("\n")));
    assert.equal(analyzed.status, "ok");
    const data = { filename: "Demo.cs", roots: filterTree(analyzed.roots, "Transform").roots };
    const expected = {
        TEXT: "MethodDeclaration Transform (Transform<T, U>(ref Dictionary<string, U? []> values)) : List<(int Left, T? Right)[]>",
        XML: '<node kind="MethodDeclaration" name="Transform" signature="Transform&lt;T, U&gt;(ref Dictionary&lt;string, U? []&gt; values)" type="List&lt;(int Left, T? Right)[]&gt;" />',
        HTML: "<li>MethodDeclaration Transform (Transform&lt;T, U&gt;(ref Dictionary&lt;string, U? []&gt; values)) : List&lt;(int Left, T? Right)[]&gt;</li>",
    } as const;
    for (const format of ["TEXT", "XML", "HTML"] as const) {
        const output = serializeStructure(data, format);
        assert.ok(output.includes(expected[format]), output);
        assert.doesNotMatch(output, /return-comment|generic-comment|parameter-comment/);
    }
});

function select(text: string, node: StructureNode): string {
    return text.slice(node.selectionRange.start, node.selectionRange.end);
}

type Operation = EditRequest["operation"];

function editedText(text: string, plan: Awaited<ReturnType<AnalyzerClient["planEdit"]>>): string {
    assert.equal(plan.rejectionReason, null);
    assert.equal(plan.replacements.length, 1);
    const [{ range, text: replacement }] = plan.replacements as [typeof plan.replacements[number]];
    return text.slice(0, range.start) + replacement + text.slice(range.end);
}

test("G1-B: preserve comments, attributes, nested regions, mixed EOL and EOF", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const a = "  /// <summary>A</summary>\r\n  [Obsolete]\n  void A() {} // keep A";
    const b = "  void B() {}";
    const region = "  #region Outer\r\n  #region Inner\n  void C() {}\r\n  #endregion\n  #endregion";
    for (const eof of ["", "\r\n"]) {
        const prefix = "class Demo {\r\n";
        const suffix = "\n}" + eof;
        const original = prefix + a + "\n" + b + "\r\n\n" + region + suffix;
        const snapshot = source(original);
        const [type] = (await client.analyze(snapshot)).roots;
        const [first, second, outer] = type!.children;
        const move = await client.planEdit({ ...snapshot, filtered: false,
            operation: { kind: "move", direction: "down", ids: [second!.id, first!.id] } });
        assert.deepEqual(move.warnings, ["csharp-order"]);
        const moved = editedText(original, move);
        assert.equal(moved, prefix + region + "\r\n\n" + a + "\n" + b + suffix);
        const [reordered] = (await client.analyze(source(moved))).roots;
        assert.deepEqual(reordered!.children.map(node => node.name), ["Outer", "A", "B"]);
        assert.equal(reordered!.children[0]?.children[0]?.children[0]?.name, "C");

        const wrap = await client.planEdit({ ...snapshot, filtered: false,
            operation: { kind: "wrapRegion", name: "  Pinned  ", ids: [first!.id, second!.id] } });
        assert.deepEqual(wrap.warnings, []);
        const wrapped = editedText(original, wrap);
        assert.equal(wrapped, prefix + "  #region Pinned\r\n" + a + "\n" + b + "\r\n  #endregion\r\n\n" + region + suffix);
        const [wrappedType] = (await client.analyze(source(wrapped))).roots;
        const [pinned] = wrappedType!.children;
        assert.deepEqual(pinned!.children.map(node => node.name), ["A", "B"]);
        const unwrap = await client.planEdit({ ...source(wrapped), filtered: false,
            operation: { kind: "unwrapRegion", ids: [pinned!.id] } });
        assert.equal(editedText(wrapped, unwrap), original);

        const c = outer!.children[0]!.children[0]!;
        const nested = await client.planEdit({ ...snapshot, filtered: false,
            operation: { kind: "wrapRegion", name: "Nested edit", ids: [c.id] } });
        assert.equal(editedText(original, nested), original.replace("  void C() {}", "  #region Nested edit\r\n  void C() {}\r\n  #endregion"));
    }
    const trailing = "class Last {}\r\n#region Closing\nclass Kept {}\r\n#endregion";
    const closing = (await client.analyze(source(trailing))).roots[1]!;
    const removed = await client.planEdit({ ...source(trailing), filtered: false,
        operation: { kind: "unwrapRegion", ids: [closing.id] } });
    assert.equal(editedText(trailing, removed), "class Last {}\r\nclass Kept {}");
});

test("G1-B: reject unsafe exchange partners and invalid selection without replacements", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const a = "void A() {}", b = "void B() {}", c = "void C() {}";
    const klass = (body: string) => "class Demo {\n" + body + "\n}";
    const examples: readonly [string, readonly string[], string, (ids: string[]) => Operation, boolean?][] = [
        [klass(a + "\nint initialized = 1;"), ["A"], "initializer-order", moveDown],
        [klass(a + "\n#region R\nint P {get;} = 1;\n#endregion"), ["A"], "initializer-order", moveDown],
        ["enum E { A = 1, B }", ["A"], "implicit-enum-value", moveDown],
        ["#if true\n" + klass(a + "\n" + b) + "\n#endif", ["A"], "non-region-directive", moveDown],
        ["#pragma warning disable\n" + klass(a + "\n" + b), ["A"], "non-region-directive", moveDown],
        ["#region Cross\nclass Demo {\n" + a + "\n#endregion\n" + b + "\n}", ["A"], "crossing-region", moveDown],
        [klass(a + "\n// detached\n\n" + b), ["A"], "ambiguous-edit-range", moveDown],
        [klass([a, b, c].join("\n")), ["A", "C"], "non-contiguous", moveDown],
        [klass(a + "\n#region R\n" + b + "\n#endregion"), ["A", "B"], "different-parent", moveDown],
        [klass(a + "\n" + b), ["A"], "filtered", moveDown, true],
        [klass(a + "\n" + b), ["A"], "invalid-region-name", ids => ({ kind: "wrapRegion", ids, name: "  " })],
        [klass(a + "\n" + b), ["A"], "invalid-region-name", ids => ({ kind: "wrapRegion", ids, name: "a\nb" })],
    ];
    for (const [text, names, reason, operation, filtered = false] of examples) {
        const snapshot = source(text);
        const nodes = flatten((await client.analyze(snapshot)).roots);
        const ids = names.map(name => nodes.find(node => node.name === name)!.id);
        const plan = await client.planEdit({ ...snapshot, filtered, operation: operation(ids) });
        assert.deepEqual([plan.rejectionReason, plan.replacements, plan.warnings], [reason, [], []], text);
    }
    const snapshot = source(klass("#region R\n" + a + "\n#endregion\n#region S\n" + b + "\n#endregion"));
    const ids = (await client.analyze(snapshot)).roots[0]!.children.map(node => node.id);
    const plan = await client.planEdit({ ...snapshot, filtered: false,
        operation: { kind: "unwrapRegion", ids: ids as [string] } });
    assert.deepEqual([plan.rejectionReason, plan.replacements], ["invalid-unwrap-selection", []]);

    function moveDown(ids: string[]): Operation {
        return { kind: "move", ids, direction: "down" };
    }
});

test("G2-B: swap XML/XAML source and validate only the supplied applicable schema", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const sequence = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="r">'
        + '<xs:complexType><xs:sequence><xs:element name="b"/><xs:element name="a"/>'
        + '</xs:sequence></xs:complexType></xs:element></xs:schema>';
    const original = "<r><a p='1'/>\r\n  <b /></r>";
    const expected = "<r><b />\r\n  <a p='1'/></r>";
    for (const [xsdText, warning] of [
        [undefined, "xsd-not-evaluated"],
        [sequence, "xsd-valid"],
        [sequence.replace('name="r"', 'name="unrelated"'), "xsd-not-evaluated"],
        [sequence.replace("<xs:element", '<xs:include schemaLocation="http://127.0.0.1:1/never.xsd"/><xs:element'), "xsd-not-evaluated"],
        ['<!DOCTYPE x [<!ENTITY outside SYSTEM "http://127.0.0.1:1/never.xsd">]><x>&outside;</x>', "xsd-not-evaluated"],
    ] as const) {
        const plan = await move(original, "xml", xsdText);
        assert.deepEqual(plan.warnings, ["xml-order", warning]);
        assert.equal(editedText(original, plan), expected);
        const [root] = (await client.analyze(source(expected, "xml"))).roots;
        assert.deepEqual(root!.children.map(node => node.name), ["b", "a"]);
    }
    const rejection = await move(original, "xml", sequence.replace('name="b"', 'name="c"'));
    assert.deepEqual([rejection.rejectionReason, rejection.replacements], ["xsd-invalid", []]);
    for (const [text, language, reason, nested] of [
        ["<r><a/>text<b/></r>", "xml", "mixed-content"],
        ["<r><a><![CDATA[ ]]></a><b/></r>", "xml", "mixed-content"],
        ['<r><a xml:space="preserve"/><b/></r>', "xml", "xml-space"],
        ["<r><a/><!-- boundary --><b/></r>", "xml", "xml-sibling-trivia"],
        ["<r><a/><?between value?><b/></r>", "xml", "xml-sibling-trivia"],
        ['<Grid xmlns:p="urn:wpf"><p:Grid.Resources><A/><B/></p:Grid.Resources></Grid>', "xaml", "xaml-resource-order", true],
        ['<Grid xmlns:p="urn:wpf"><A><p:ResourceDictionary/></A><B/></Grid>', "xaml", "xaml-resource-order"],
        ['<Grid xmlns:p="urn:wpf"><A/><B><p:Button.Resources/></B></Grid>', "xaml", "xaml-resource-order"],
    ] as const) {
        const plan = await move(text, language, undefined, nested);
        assert.deepEqual([plan.rejectionReason, plan.replacements], [reason, []], text);
    }
    const xaml = '<Grid xmlns:p="urn:wpf"><p:A><p:Nested /></p:A>  <p:B/></Grid>';
    const xamlPlan = await move(xaml, "xaml");
    assert.deepEqual(xamlPlan.warnings, ["xaml-order"]);
    assert.equal(editedText(xaml, xamlPlan), '<Grid xmlns:p="urn:wpf"><p:B/>  <p:A><p:Nested /></p:A></Grid>');

    async function move(text: string, language: "xaml" | "xml", xsdText?: string, nested = false) {
        const snapshot = source(text, language);
        const [root] = (await client.analyze(snapshot)).roots;
        const picked = nested ? root!.children[0]!.children[0]! : root!.children[0]!;
        return client.planEdit({ ...snapshot, filtered: false, operation: { kind: "move", direction: "down", ids: [picked.id] },
            ...(xsdText === undefined ? {} : { xsdText }) });
    }
});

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

test("G1-A: preserve escaped C# identifiers in display, search, export and source ranges", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const escapedMethod = String.raw`\u004dethod`;
    const escapedField = String.raw`\u0066ield`;
    const text = `class @class { int @event, ${escapedField}; void @return() {} void ${escapedMethod}() {} }`;
    const analysis = await client.analyze(source(text));
    assert.equal(analysis.status, "ok");
    const type = analysis.roots[0]!;
    assert.equal(type.name, "@class");
    assert.equal(text.slice(type.selectionRange.start, type.selectionRange.end), "@class");
    assert.deepEqual(type.children.map(child => child.name), [`@event, ${escapedField}`, "@return", escapedMethod]);

    for (const [query, selectedText] of [["@event", "@event"], [escapedField, "@event"],
        ["@return", "@return"], [escapedMethod, escapedMethod]] as const) {
        const filtered = filterTree(analysis.roots, query);
        assert.equal(filtered.count, 1);
        const member = filtered.roots[0]!.children[0]!.node;
        assert.equal(text.slice(member.selectionRange.start, member.selectionRange.end), selectedText);
        assert.ok(serializeStructure({ filename: "Escaped.cs", roots: filtered.roots }, "TEXT").includes(query));
    }
    assert.deepEqual(type.children.slice(1).map(child => child.signature), ["@return()", `${escapedMethod}()`]);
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
        [1, "bad-edit", undefined], [1, "document-over-limit", undefined], [1, "shutdown", undefined],
    ]);
    assert.deepEqual(responses[3]?.result, { protocolVersion: 1 });
    assert.deepEqual(responses[8]?.result, {
        uri: snapshot.uri, version: snapshot.version, replacements: [], warnings: [], rejectionReason: "invalid-selection",
    });
    assert.deepEqual(responses[9]?.result, {
        uri: snapshot.uri, version: snapshot.version, replacements: [], warnings: [], rejectionReason: "filtered",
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
    const large = "<r><!--😀" + " ".repeat(262_144 - "<r><!--😀--></r>".length) + "--></r>";
    assert.equal(large.length, 262_144);
    for (const [text, code, nodes] of [
        [large, "document-limit", 1],
        ["<r>".repeat(64) + "</r>".repeat(64), "depth-limit", 64],
        ["<r>" + "<x/>".repeat(9_999) + "</r>", "node-limit", 10_000],
    ] as const) {
        const result = await client.analyze(source(text, "xml"));
        assert.deepEqual([result.status, result.diagnostics], ["ok", []]);
        const pending = [...result.roots];
        let count = 0;
        while (pending.length) {
            const node = pending.pop()!;
            count++;
            pending.push(...node.children);
        }
        assert.equal(count, nodes);
        const over = code === "depth-limit" ? "<r>" + text + "</r>"
            : code === "node-limit" ? text.replace("</r>", "<x/></r>") : text + " ";
        const rejected = await client.analyze(source(over, "xml"));
        assert.deepEqual([rejected.status, rejected.roots, rejected.diagnostics[0]?.code], ["error", [], code]);
    }
});

test("G5-A: selection and XSD exact boundaries are accepted independently", async t => {
    const client = new AnalyzerClient(executable);
    t.after(() => client.shutdown());
    const document = source("<r>" + Array.from({ length: 130 }, (_, index) => `<x id="${index}"/>`).join("") + "</r>", "xml");
    const analyzed = await client.analyze(document);
    assert.equal(analyzed.status, "ok");
    const children = analyzed.roots[0]!.children;
    assert.equal(children.length, 130);
    const ids = children.slice(1, 129).map(node => node.id);
    const direction = "up";
    const kind = "move";
    const filtered = false;
    const allowed = await client.planEdit({ ...document, filtered, operation: { kind, direction, ids } });
    assert.equal(allowed.rejectionReason, null);
    assert.equal(allowed.replacements.length, 1);
    await assert.rejects(client.planEdit({ ...document, filtered,
        operation: { kind, direction, ids: [...ids, children[129]!.id] } }), /request-rejected/);

    const before = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">'
        + '<xs:element name="r"><xs:complexType><xs:sequence><xs:element name="x" type="xs:anyType" minOccurs="0" maxOccurs="unbounded"/>'
        + "</xs:sequence></xs:complexType></xs:element></xs:schema>";
    const xsdText = before.padEnd(32_768, " ");
    const edit = { ...document, filtered, xsdText, operation: { kind, direction, ids: [children[1]!.id] } } as const;
    const withSchema = await client.planEdit(edit);
    assert.equal(withSchema.rejectionReason, null);
    assert.equal(withSchema.replacements.length, 1);
    assert.ok(withSchema.warnings.includes("xsd-valid"));
    await assert.rejects(client.planEdit({ ...edit, xsdText: xsdText + " " }), /request-rejected/);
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
