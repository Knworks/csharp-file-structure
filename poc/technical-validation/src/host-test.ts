import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { extensions } from "vscode";

/** Activates the installed VSIX and verifies a real Roslyn response. */
export async function run(): Promise<void> {
    const extension = extensions.getExtension("knworks.csharp-file-structure-poc");
    assert.ok(extension);
    assert.equal(extensions.getExtension("ms-dotnettools.csharp"), undefined);
    const marker = process.env.POC_VSCODE_MARKER;
    assert.ok(marker);
    const api = await extension.activate() as { smoke(): Promise<unknown> };
    const result = JSON.stringify(await api.smoke());
    assert.match(result, /\.NET 10\./);
    assert.match(result, /"roslyn":"5\.0\.0\.0"/);
    assert.match(result, /日本語/);
    assert.match(result, /"version":7/);
    writeFileSync(marker, result);
}
