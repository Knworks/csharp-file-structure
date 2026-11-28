import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { commands, extensions, Position, Range, Uri, window, workspace, type TextEditor } from "vscode";

/** Activates the installed VSIX and verifies both Roslyn and a minimal editor transaction. */
export async function run(): Promise<void> {
    const extension = extensions.getExtension("knworks.csharp-file-structure-poc");
    assert.ok(extension);
    assert.equal(extensions.getExtension("ms-dotnettools.csharp"), undefined);
    const marker = process.env.POC_VSCODE_MARKER;
    assert.ok(marker);
    const api = await extension.activate() as { smoke(): Promise<unknown> };
    const smoke = await api.smoke();
    const result = JSON.stringify(smoke);
    assert.match(result, /\.NET 10\./);
    assert.match(result, /"roslyn":"5\.0\.0\.0"/);
    assert.match(result, /日本語/);
    assert.match(result, /"version":7/);
    const editorChecks = await verifyEditor(dirname(marker));
    writeFileSync(marker, JSON.stringify({ smoke, editorChecks }));
}

async function verifyEditor(directory: string): Promise<string[]> {
    const file = Uri.file(join(directory, "transaction.cs"));
    const original = "class C {\n    void A() {}\n    void B() {}\n}\n";
    const edited = "class C {\n    void B() {}\n    void A() {}\n}\n";
    writeFileSync(file.fsPath, original);
    const document = await workspace.openTextDocument(file);
    try {
        const editor = await window.showTextDocument(document);
        const range = new Range(1, 0, 3, 0);
        const replacement = "    void B() {}\n    void A() {}\n";
        const version = document.version;

        assert.equal(await applyCandidate(editor, file, version, range, replacement, false), false);
        assert.equal(document.getText(), original);
        assert.equal(await editor.edit((edit) => edit.insert(new Position(0, 0), "// external\n")), true);
        assert.equal(await applyCandidate(editor, file, version, range, replacement, true), false);
        assert.equal(document.getText(), "// external\n" + original);
        await commands.executeCommand("undo");
        assert.equal(document.getText(), original);

        assert.equal(await applyCandidate(editor, file, document.version, range, replacement, true), true);
        assert.equal(document.getText(), edited);
        assert.equal(document.isDirty, true);
        await commands.executeCommand("undo");
        assert.equal(document.getText(), original);
        await commands.executeCommand("redo");
        assert.equal(document.getText(), edited);
        await commands.executeCommand("undo");
        assert.equal(document.getText(), original);
        await commands.executeCommand("workbench.action.files.setActiveEditorReadonlyInSession");
        const readOnlyVersion = document.version;
        try {
            const reported = await editor.edit((edit) => edit.replace(range, replacement));
            assert.equal(document.version, readOnlyVersion, "readonly version must be unchanged");
            assert.equal(document.getText(), original, "readonly content must be unchanged");
            assert.equal(await applyCandidate(editor, file, readOnlyVersion, range, replacement, true), false);
            return ["cancel", "stale-version", "single-edit", "undo", "redo", "read-only-unchanged",
                "read-only-api-returned-" + String(reported)];
        } finally {
            await commands.executeCommand("workbench.action.files.setActiveEditorWriteableInSession");
        }
    } finally {
        // The driver owns this temporary file and never writes it back after opening it.
        await commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
    }
}

async function applyCandidate(editor: TextEditor, uri: Uri, version: number, range: Range,
    replacement: string, confirmed: boolean): Promise<boolean> {
    if (!confirmed || window.activeTextEditor !== editor || editor.document.uri.toString() !== uri.toString()
        || editor.document.version !== version) {
        return false;
    }

    const original = editor.document.getText();
    const expected = original.slice(0, editor.document.offsetAt(range.start)) + replacement
        + original.slice(editor.document.offsetAt(range.end));
    if (expected === original) {
        return false;
    }

    const reported = await editor.edit((edit) => edit.replace(range, replacement), { undoStopBefore: true, undoStopAfter: true });
    return reported && editor.document.version > version && editor.document.getText() === expected;
}
