import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StructureNode } from "../../src/models/analysis";
import { StructureService } from "../../src/services/structureService";
import type { ViewDocument } from "../../src/services/structureService";
import { captureTreeIdentity, filterTree, matchTree } from "../../src/services/structureTree";

const file: ViewDocument = { identity: {}, uri: "file:///demo.cs", version: 1, filename: "demo.cs", path: "/demo.cs",
    languageId: "csharp", readonly: false };

function node(id: string, name: string, children: readonly StructureNode[] = [], kind = "MethodDeclaration"): StructureNode {
    return { id, kind, name, children, signature: null, declaredType: null, modifiers: null, namespaceUri: null,
        attributes: null, identifier: null, editRange: null, startTagRange: null, endTagRange: null,
        declarationRange: { start: 0, end: 2 }, selectionRange: { start: 0, end: 1 } };
}

function show(service: StructureService, document: ViewDocument, roots: readonly StructureNode[]): void {
    service.update(document, { kind: "result", result: { uri: document.uri, version: document.version, status: "ok",
        roots, diagnostics: [] } });
}

describe("Host structure state", () => {
    it("keeps the tree read-only while the same document updates and rejects stale IDs even when they are reused", () => {
        const service = new StructureService();
        const before = node("same-id", "Before");
        show(service, file, [before]);
        service.select(before.id, "single");
        const oldTarget = service.state(true).target;
        assert.ok(oldTarget);
        assert.equal(service.accepts({ ...oldTarget }), true);
        const changed = { ...file, version: 2 };
        service.update(changed, { kind: "loading" });
        assert.equal(service.state(true).rows[0]?.label, "Before");
        assert.equal(service.state(true).searchable, true);
        assert.equal(service.state(true).interactive, false);
        assert.equal(service.navigation(before.id, "doubleClick"), undefined);
        assert.equal(service.accepts({ ...oldTarget }), false);

        show(service, changed, [node(before.id, "Different")]);
        assert.deepEqual(service.state(true).selected, []);
        assert.equal(service.accepts({ ...oldTarget }), false);
    });

    it("recovers unique IDs, scroll and focus while discarding an entire ambiguous selection", () => {
        const service = new StructureService();
        show(service, file, [node("c1", "Demo", [node("a1", "A"), node("b1", "B")], "ClassDeclaration")]);
        service.select("a1", "single");
        service.select("b1", "toggle");
        service.rememberScroll("a1", 7);
        show(service, { ...file, version: 2 }, [node("c2", "Demo", [node("a2", "A"), node("b2", "B")], "ClassDeclaration")]);
        assert.deepEqual(service.state(true).selected, ["a2", "b2"]);
        assert.equal(service.state(true).focus, "b2");
        assert.deepEqual(service.state(true).scroll, { id: "a2", offset: 7 });
        show(service, { ...file, version: 3 }, [node("c3", "Demo", [node("a3", "A"), node("b3", "B"), node("b4", "B")], "ClassDeclaration")]);
        assert.deepEqual(service.state(true).selected, []);
        assert.equal(service.state(true).focus, "c3");
        assert.deepEqual(service.state(true).scroll, { id: "a3", offset: 7 });
    });

    it("retains the normal expansion per unchanged document and drops hidden selection permanently", () => {
        const service = new StructureService();
        const roots = [node("class", "Demo", [node("a", "Region", [node("a-nested", "内部")], "Region"),
            node("b", "Region", [node("b-nested", "別")], "Region")], "ClassDeclaration")];
        show(service, file, roots);
        assert.equal(service.state(true).rows[0]?.expanded, true);
        assert.deepEqual(service.state(true).rows[0]?.children.map(row => row.expanded), [true, true]);
        service.expand("b");
        service.select("a-nested", "single");
        service.filter("別");
        assert.deepEqual(service.state(true).selected, []);
        assert.equal(service.state(true).focus, "class");
        assert.equal(service.state(true).rows[0]?.children[0]?.id, "b");
        assert.equal(service.state(true).rows[0]?.children[0]?.expanded, true);
        service.filter("");
        assert.deepEqual(service.state(true).selected, []);
        assert.deepEqual(service.state(true).rows[0]?.children.map(row => row.expanded), [true, false]);
        service.update(undefined, { kind: "unsupported" });
        show(service, file, roots);
        assert.deepEqual(service.state(true).rows[0]?.children.map(row => row.expanded), [true, false]);
    });

    it("keeps direct matches and their descendants without counting inherited rows or changing order", () => {
        const roots = [node("r", "Root", [node("a", "MixedCase", [node("i", "Child")]), node("b", "Other"), node("c", "mixedcase")])];
        const filtered = filterTree(roots, "MIXEDCASE");
        assert.equal(filtered.count, 2);
        assert.deepEqual([...filtered.paths], ["r"]);
        assert.deepEqual(filtered.roots[0]?.children.map(row => row.node.id), ["a", "c"]);
        assert.deepEqual(filtered.roots[0]?.children[0]?.children.map(row => [row.node.id, row.direct]), [["i", false]]);
    });

    it("retains only matching fields for a closed document and restores expansion when reopened", () => {
        const document = { ...file, languageId: "xml" };
        const makeTree = (id: string): StructureNode => ({
            ...node(id, "entry", [node(id + "-child", "child", [], "Element")], "Element"),
            attributes: [{ name: "data", localName: "data", namespaceUri: "", value: "not needed for expansion" }],
        });
        const original = makeTree("before");
        const identity = captureTreeIdentity([original]);
        for (const row of [identity[0], identity[0]?.children[0]]) {
            assert.ok(row);
            assert.equal("attributes" in row, false);
            assert.equal("declarationRange" in row, false);
        }
        const reopened = makeTree("after");
        assert.equal(matchTree(identity, [reopened]).get("before"), "after");

        const service = new StructureService();
        show(service, document, [original]);
        service.expand("before");
        service.update(undefined, { kind: "unsupported" });
        show(service, { ...document, identity: {} }, [reopened]);
        assert.equal(service.state(true).rows[0]?.id, "after");
        assert.equal(service.state(true).rows[0]?.expanded, false);
    });
});
