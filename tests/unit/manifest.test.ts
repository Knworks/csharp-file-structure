import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { extensionId, showStructureCommandId, structureViewId } from "../../src/identifiers";

interface Manifest {
    name: string;
    publisher: string;
    engines: { vscode: string };
    main: string;
    dependencies?: Record<string, string>;
    contributes: {
        viewsContainers: { activitybar: { id: string; icon: string }[] };
        views: Record<string, { type: string; id: string }[]>;
        commands: { command: string }[];
    };
}

// Tests run from out/tests/unit, so the repository root is three levels up.
const repositoryRoot = join(__dirname, "..", "..", "..");
const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as Manifest;

describe("product manifest", () => {
    it("identifies the extension as knworks.csharp-file-structure", () => {
        assert.equal(`${manifest.publisher}.${manifest.name}`, "knworks.csharp-file-structure");
        assert.equal(extensionId, "knworks.csharp-file-structure");
    });

    it("requires at least VS Code 1.148.0", () => {
        assert.equal(manifest.engines.vscode, "^1.148.0");
    });

    it("registers the structure webview in a dedicated activity bar container", () => {
        const [container] = manifest.contributes.viewsContainers.activitybar;
        assert.ok(container);
        assert.deepEqual(manifest.contributes.views[container.id], [
            { type: "webview", id: structureViewId, name: "C# File Structure" },
        ]);
    });

    it("declares the show command used by the Host", () => {
        assert.deepEqual(manifest.contributes.commands.map((entry) => entry.command), [showStructureCommandId]);
    });

    it("points main at the Host build output and has no runtime npm dependencies", () => {
        assert.equal(manifest.main, "./dist/host/extension.js");
        assert.equal(manifest.dependencies, undefined);
    });
});
