import assert from "node:assert/strict";
import { it } from "node:test";
import type { StructureNode } from "../../src/models/analysis";
import { serializeStructure } from "../../src/services/structureExport";
import { filterTree } from "../../src/services/structureTree";

function node(kind: string, name: string, children: readonly StructureNode[] = []): StructureNode {
    return {
        id: "internal-id", kind, name, children, signature: null, declaredType: null, modifiers: null, namespaceUri: null,
        attributes: [{ name: "private", localName: "private", namespaceUri: "private-ns", value: "internal-attribute" }],
        identifier: "internal-identifier", editRange: null, startTagRange: null, endTagRange: null,
        declarationRange: { start: 18, end: 98 }, selectionRange: { start: 19, end: 32 },
    };
}

it("exports only the allowed fields and normalizes XML-invalid characters in all formats", () => {
    const region = node("Region", "Match ⛵𠮷 <b>&\"'\t\r\nnext\u0001\uD800");
    const method = { ...node("MethodDeclaration", "Get"), signature: "Get<T>()", declaredType: "T" };
    const roots = [node("ClassDeclaration", "Demo", [{ ...region, children: [method] }, node("Region", "Excluded")])];
    const snapshot = { filename: "demo&\".cs", roots: filterTree(roots, "match").roots };
    assert.equal(serializeStructure(snapshot, "TEXT"), [
        'demo&".cs', "ClassDeclaration Demo", "  Region Match ⛵𠮷 <b>&\"'\t next��",
        "    MethodDeclaration Get (Get<T>()) : T", "",
    ].join("\n"));
    assert.equal(serializeStructure(snapshot, "XML"), [
        '<?xml version="1.0" encoding="UTF-8"?>', '<structure version="1" file="demo&amp;&quot;.cs">',
        '  <node kind="ClassDeclaration" name="Demo">',
        '    <node kind="Region" name="Match ⛵𠮷 &lt;b&gt;&amp;&quot;&apos;&#x9; next��">',
        '      <node kind="MethodDeclaration" name="Get" signature="Get&lt;T&gt;()" type="T" />',
        "    </node>", "  </node>", "</structure>", "",
    ].join("\n"));
    assert.equal(serializeStructure(snapshot, "HTML"), [
        "<!doctype html>", '<html lang="ja">', "<head>", '  <meta charset="utf-8">',
        '  <title>demo&amp;".cs</title>',
        "  <style>body { font-family: system-ui, sans-serif; } li { white-space: pre-wrap; }</style>",
        "</head>", "<body>", '  <h1>demo&amp;".cs</h1>', "  <ul>", "    <li>ClassDeclaration Demo", "      <ul>",
        "        <li>Region Match ⛵𠮷 &lt;b&gt;&amp;\"'\t next��", "          <ul>",
        "            <li>MethodDeclaration Get (Get&lt;T&gt;()) : T</li>",
        "          </ul>", "        </li>", "      </ul>", "    </li>", "  </ul>", "</body>", "</html>", "",
    ].join("\n"));
});
