import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { access, chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import type { Browser, Frame, Page } from "playwright-core";
import * as vscode from "vscode";
import { showStructureCommandId } from "../../../src/identifiers";
import type { DocumentSnapshot, EditRequest } from "../../../src/models/analysis";
import type { HostMessage, ViewMessage } from "../../../src/models/viewProtocol";
import { verifyExport } from "./exportProbe";

type Receiver = {
    documents: { activeEditorChanged(): void };
    receive(value: unknown): void;
    applyReplacement(editor: vscode.TextEditor, range: vscode.Range, text: string): Thenable<boolean>;
    checkFileReadonly(document: vscode.TextDocument): Promise<boolean>;
};

/** Observes the real receiver and can delay delivery of a real analyzer result. */
export function observeView(root: string) {
    // Use the activated extension's cached modules. Windows path casing may otherwise load another copy.
    function loadedModule<T>(relativePath: string): T {
        const key = join(root, relativePath);
        const filename = Object.keys(require.cache).find(path => process.platform === "win32"
            ? path.toLowerCase() === key.toLowerCase() : path === key);
        assert.ok(filename, `Activated Host did not load ${relativePath}`);
        return require.cache[filename]?.exports as T;
    }
    const { AnalyzerClient } = loadedModule<typeof import("../../../src/services/analyzerClient")>("dist/host/services/analyzerClient.js");
    const { StructureViewProvider } = loadedModule<typeof import("../../../src/views/structureViewProvider")>("dist/host/views/structureViewProvider.js");
    const receiver = StructureViewProvider.prototype as unknown as Receiver;
    const receive = receiver.receive;
    const applyReplacement = receiver.applyReplacement;
    const checkFileReadonly = receiver.checkFileReadonly;
    const analyze = AnalyzerClient.prototype.analyze;
    const planEdit = AnalyzerClient.prototype.planEdit;
    const messages: ViewMessage[] = [];
    const requests: { snapshot: DocumentSnapshot; time: number }[] = [];
    const edits: EditRequest[] = [];
    let instance: Receiver | undefined;
    let holdVersion: number | undefined;
    let releaseResponse: (() => void) | undefined;
    let heldDelivered = false;
    let afterApply: (() => Promise<void>) | undefined;
    let applications = 0;
    let heldPermission: { uri: string; ready?: boolean; release?: () => void } | undefined;

    receiver.receive = function (value: ViewMessage): void {
        instance = this;
        messages.push(value);
        receive.call(this, value);
    };
    AnalyzerClient.prototype.analyze = async function (snapshot) {
        requests.push({ snapshot, time: performance.now() });
        const result = await analyze.call(this, snapshot);
        if (snapshot.version === holdVersion && snapshot.text.includes("HeldOldVersion")) {
            await new Promise<void>(resolve => { releaseResponse = resolve; });
            heldDelivered = true;
        }
        return result;
    };
    AnalyzerClient.prototype.planEdit = function (request) {
        edits.push(request);
        return planEdit.call(this, request);
    };
    receiver.applyReplacement = async function (editor, range, text) {
        applications++;
        const after = afterApply;
        afterApply = undefined;
        const applied = await applyReplacement.call(this, editor, range, text);
        await after?.();
        return applied;
    };
    receiver.checkFileReadonly = async function (document) {
        const held = heldPermission?.uri === document.uri.toString() && !heldPermission.release ? heldPermission : undefined;
        const readonly = await checkFileReadonly.call(this, document);
        if (held) {
            await new Promise<void>(resolve => {
                held.ready = readonly;
                held.release = resolve;
            });
        }
        return readonly;
    };
    return {
        messages, requests, edits,
        get applications() { return applications; },
        reanalyze() {
            assert.ok(instance);
            instance.documents.activeEditorChanged();
        },
        holdPermission(uri: vscode.Uri) { heldPermission = { uri: uri.toString() }; },
        async waitPermission() {
            await until(() => heldPermission?.release, "the held filesystem permission result");
            return heldPermission?.ready;
        },
        releasePermission() {
            heldPermission?.release?.();
            heldPermission = undefined;
        },
        competeAfterApply(action: () => Promise<void>) { afterApply = action; },
        hold(version: number) { holdVersion = version; },
        waitHeld: () => until(() => releaseResponse, "the old analyzer response"),
        async release() {
            assert.ok(releaseResponse);
            releaseResponse();
            await until(() => heldDelivered, "delivery of the old response");
        },
        replay(value: ViewMessage) {
            assert.ok(instance);
            receive.call(instance, value);
        },
        restore() {
            releaseResponse?.();
            receiver.receive = receive;
            receiver.applyReplacement = applyReplacement;
            heldPermission?.release?.();
            receiver.checkFileReadonly = checkFileReadonly;
            AnalyzerClient.prototype.analyze = analyze;
            AnalyzerClient.prototype.planEdit = planEdit;
        },
    };
}

const code = [
    "class Demo {",
    "#region 日本語の処理",
    "#region Nested",
    "int Over(int value) => value;",
    "string Over(string value) => value;",
    "#endregion",
    "#endregion",
    "void Alpha() {}",
    "void Beta() {}",
    "void Gamma() {}",
    `void VeryLongSignature(${"Dictionary<string, List<Dictionary<string, long>>> extraordinarilyLongParameterName"}) {}`,
    "}",
].join("\n");

export async function verifyView(probe: ReturnType<typeof observeView>): Promise<void> {
    const root = process.env.CSHARP_FILE_STRUCTURE_PROFILE_ROOT;
    const settingsPath = process.env.CSHARP_FILE_STRUCTURE_TEST_SETTINGS;
    assert.ok(root && settingsPath);
    const browser = await connectToWorkbench();
    try {
        const codeEditor = await showFile(root, "VeryLongFileNameThatMustKeepItsSuffixVisibleInTheStructureView.cs", code);
        await vscode.commands.executeCommand(showStructureCommandId);
        const [page, frame] = await findStructureView(browser);
        if (process.env.CSHARP_FILE_STRUCTURE_TEST_RESTRICTED === "yes") {
            await verifyUntrustedSchema(page, frame, probe);
            return;
        }
        try {
            await item(frame, "Class Demo").waitFor();
            await verifySearchAndSelection(page, frame, codeEditor, probe);
            await verifyFollowing(frame, root, codeEditor, probe);
            const currentFrame = await verifyLayout(page, codeEditor);
            await verifyReadonlySetting(currentFrame, root, probe);
            await verifyEditing(page, currentFrame, root, probe);
            await verifyXamlEditing(page, currentFrame, root, probe);
            await verifyLocalSchema(page, currentFrame, root, probe);
            await verifyClearedEditStatus(page, currentFrame, root);
            await verifyExport(page, currentFrame, root, probe.replay, probe.messages);
            const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
            assert.equal(settings["csharpFileStructure.autoNavigate"], true);
            assert.equal(vscode.workspace.getConfiguration("csharpFileStructure").inspect("autoNavigate")?.workspaceValue, undefined);
            console.log(`G3-B: global autoNavigate persisted in the isolated profile (${vscode.version}, Playwright 1.65.1).`);
        } catch (error) {
            console.error("View state at failure:", await page.frames().at(-1)?.locator("body").innerText({ timeout: 1000 }).catch(() => "(frame unavailable)"));
            console.error("Workbench dialogs:", await page.locator("[role=dialog], .monaco-dialog-box").allTextContents());
            console.error("Edit plans:", probe.edits.map(edit => edit.operation.kind));
            console.error("Recent view events:", probe.messages.slice(-8));
            throw error;
        }
    } finally {
        await browser.close();
    }
}

/** Connects to the loopback endpoint created by the isolated test launcher. */
export async function connectToWorkbench(): Promise<Browser> {
    const portPath = process.env.CSHARP_FILE_STRUCTURE_CDP_PORT_FILE;
    assert.ok(portPath);
    const port = await until(() => {
        try { return readFileSync(portPath, "utf8"); } catch { return undefined; }
    }, "test-only loopback CDP endpoint");
    assert.match(port, /^\d+$/);
    return chromium.connectOverCDP(`http://127.0.0.1:${port}`);
}

/** Finds the product Webview in the test workbench. */
export async function findStructureView(browser: Browser): Promise<readonly [Page, Frame]> {
    return until(async () => {
        for (const context of browser.contexts()) {
            for (const page of context.pages()) {
                for (const frame of page.frames()) {
                    if (await frame.locator("#tree[aria-multiselectable=true]").count().catch(() => 0) === 1) {
                        return [page, frame] as const;
                    }
                }
            }
        }
        return undefined;
    }, "the product Webview frame");
}

async function verifyUntrustedSchema(page: Page, frame: Frame, probe: ReturnType<typeof observeView>): Promise<void> {
    assert.equal(vscode.workspace.isTrusted, false);
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(workspace);
    const original = "<r><a/><b/></r>";
    const editor = await showFile(workspace.fsPath, "Restricted.xml", original);
    const schema = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="r" type="xs:string"/></xs:schema>';
    await writeFile(join(workspace.fsPath, "schema.xsd"), schema);
    const config = vscode.workspace.getConfiguration("csharpFileStructure", editor.document.uri);
    await config.update("xmlSchemaPath", "schema.xsd", vscode.ConfigurationTarget.Global);
    assert.equal(vscode.workspace.getConfiguration("csharpFileStructure", editor.document.uri).get("xmlSchemaPath"), "schema.xsd");
    await item(frame, "Element a").click();
    const down = frame.getByRole("button", { name: "下へ移動" });
    await expectAttribute(down, "aria-disabled", "false");
    await down.press("Enter");
    const confirmation = page.locator(".monaco-dialog-box");
    await confirmation.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
    assert.match(await confirmation.innerText(), /未評価/);
    assert.equal(probe.edits.length, 1);
    assert.equal(probe.edits[0]?.xsdText, undefined);
    await page.keyboard.press("Escape");
    await expectAttribute(down, "aria-disabled", "false");
    assert.equal(editor.document.getText(), original);
    console.log("G2-B: restricted workspace verified in VS Code, locally configured XSD did not reach the analyzer.");
}

async function verifyEditing(page: Page, frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const original = "class Editing {\n    void First() {}\n    void Second() {}\n    void Third() {}\n}";
    const moved = "class Editing {\n    void Second() {}\n    void First() {}\n    void Third() {}\n}";
    const editor = await showFile(root, "Editing.cs", original);
    await expectDocument(frame, "Editing.cs");
    const document = editor.document;
    const first = item(frame, "Method First() void");
    const second = item(frame, "Method Second() void");
    const down = frame.getByRole("button", { name: "下へ移動" });
    const dialog = page.locator(".monaco-dialog-box");
    const status = frame.locator("#edit-status");
    const events: string[] = [];
    const observer = vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document === document && event.contentChanges.length) {
            events.push(event.document.getText());
        }
    });
    try {
        await first.click();
        const initialVersion = document.version;
        await expectAttribute(down, "aria-disabled", "false");
        await down.press("Enter");
        await dialog.waitFor({ timeout: 8_000 });
        await page.keyboard.press("Escape");
        await expectAttribute(down, "aria-disabled", "false");
        await expectFocused(down);
        assert.deepEqual([document.getText(), document.version, events.length], [original, initialVersion, 0]);

        const beforeMove = probe.edits.length;
        await down.press("Enter");
        await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
        assert.match(await dialog.innerText(), /Editing\.cs.*選択1件.*下/);
        const request = probe.messages.filter(message => message.type === "move").at(-1);
        assert.ok(request);
        probe.replay(request);
        probe.replay(request);
        await confirmMove(page);
        await until(() => document.getText() === moved, "moved editor text");
        assert.deepEqual(events, [moved]);
        assert.equal(probe.edits.length, beforeMove + 1);
        assert.equal(document.version, initialVersion + 1);
        assert.equal(document.isDirty, true);
        await expectAttribute(first, "aria-selected", "true");
        await editorUndoRedo(page, editor, original, moved);
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === original, "original after the edit fixture undo");

        const allowStart = async () => {
            await vscode.commands.executeCommand(showStructureCommandId);
            await first.click();
            await expectAttribute(first, "aria-selected", "true");
            await expectAttribute(down, "aria-disabled", "false");
            await down.press("Enter");
            await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
        };
        await allowStart();
        const competing = original + "\n// typed while confirming";
        assert.equal(await editor.edit(builder => builder.insert(document.positionAt(original.length), "\n// typed while confirming")), true);
        const changedVersion = document.version;
        const changes = events.length;
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("変更されたため"), "stale candidate status");
        assert.deepEqual([document.getText(), document.version, events.length], [competing, changedVersion, changes]);
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === original, "undo of competing user change");

        await allowStart();
        const selection = probe.messages.filter(message => message.type === "select").at(-1);
        assert.ok(selection?.type === "select");
        const secondId = await second.getAttribute("data-id");
        assert.ok(secondId);
        probe.replay({ ...selection, id: secondId });
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("変更されたため"), "changed selection status");
        assert.equal(document.getText(), original);
        await allowStart();
        const beforeConflict = probe.applications;
        const conflict = "\n// another editor action";
        probe.competeAfterApply(async () => {
            assert.equal(document.getText(), moved);
            assert.equal(await editor.edit(builder => builder.insert(document.positionAt(moved.length), conflict)), true);
        });
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("構造を更新します"), "post-apply text mismatch");
        assert.equal(probe.applications, beforeConflict + 1);
        assert.equal(document.getText(), moved + conflict);
        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === moved, "undo only the overlapping user change");
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === original, "undo the applied move");

        await allowStart();
        const search = frame.getByRole("textbox", { name: "構造を検索" });
        await search.evaluate(node => {
            const input = node as HTMLInputElement;
            input.value = "Second";
            input.dispatchEvent(new InputEvent("input", { bubbles: true }));
        });
        await frame.locator("#search-notice").waitFor({ timeout: 8_000 });
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("変更されたため"), "changed search status");
        assert.equal(document.getText(), original);
        await search.fill("");

        await allowStart();
        const other = await showFile(root, "Other.cs", "class Other { }");
        await confirmMove(page);
        assert.equal(document.getText(), original);
        assert.equal(other.document.getText(), "class Other { }");
        assert.equal(vscode.window.activeTextEditor, other);
        assert.equal(await frame.locator("#filename-text").textContent(), "Other.cs");
        await vscode.window.showTextDocument(document);

        await first.click();
        await second.click({ modifiers: ["Shift"] });
        await expectAttribute(first, "aria-selected", "true");
        await expectAttribute(second, "aria-selected", "true");
        const wrap = frame.getByRole("button", { name: "Regionで囲む" });
        await expectAttribute(wrap, "aria-disabled", "false");
        await wrap.press("Enter");
        const name = page.locator(".quick-input-widget input");
        await name.waitFor({ timeout: 8_000 });
        await name.fill("   ");
        await name.press("Enter");
        await name.waitFor({ timeout: 8_000 });
        assert.equal(document.getText(), original);
        await name.fill("  Group  ");
        await name.press("Enter");
        const wrapped = "class Editing {\n    #region Group\n    void First() {}\n    void Second() {}\n    #endregion\n    void Third() {}\n}";
        await until(() => document.getText() === wrapped, "wrapped editor text");
        const group = item(frame, "Region #region Group");
        await group.locator(":scope > .row").click();
        const unwrap = frame.getByRole("button", { name: "Region解除" });
        await expectAttribute(unwrap, "aria-disabled", "false");
        await unwrap.press("Enter");
        await until(() => document.getText() === original, "unwrapped editor text");
        await editorUndoRedo(page, editor, wrapped, original);
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === wrapped, "undo of unwrap");
        await vscode.commands.executeCommand("undo");
        await until(() => document.getText() === original, "one undo of wrap");
        await vscode.commands.executeCommand("redo");
        await until(() => document.getText() === wrapped, "wrap redo");
        await vscode.commands.executeCommand("undo");

        await verifyFilePermissionRecovery(page, frame, root, probe);

        await vscode.window.showTextDocument(document);
        await vscode.commands.executeCommand("workbench.action.files.setActiveEditorReadonlyInSession");
        const readonlyVersion = document.version;
        const analyses = probe.requests.length;
        await allowStart();
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("構造を更新します"), "session read-only failure");
        await until(() => probe.requests.slice(analyses).some(entry => entry.snapshot.version === readonlyVersion
            && entry.snapshot.uri === document.uri.toString()), "analysis after editor failure");
        assert.deepEqual([document.getText(), document.version], [original, readonlyVersion]);
        assert.equal(readFileSync(document.uri.fsPath, "utf8"), original);
        console.log("G3-C/G3-D: real modal cancel/continue, replay, version, selection, search and editor races, post-apply mismatch, wrap/unwrap, filesystem/config/session read-only, reanalysis, Undo/Redo.");
    } finally {
        observer.dispose();
    }
}

async function verifyFilePermissionRecovery(page: Page, frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const original = "class FilePermission {\n    void First() {}\n    void Second() {}\n    #region Group\n    void Third() {}\n    #endregion\n}";
    const filename = "FilePermission.cs";
    const file = join(root, filename);
    const first = item(frame, "Method First() void");
    const group = item(frame, "Region #region Group");
    const down = frame.getByRole("button", { name: "下へ移動" });
    const wrap = frame.getByRole("button", { name: "Regionで囲む" });
    const unwrap = frame.getByRole("button", { name: "Region解除" });
    await writeFile(file, original);
    await chmod(file, 0o444);
    try {
        const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file));
        const document = editor.document;
        const version = document.version;
        await expectDocument(frame, filename);
        await first.click();
        await expectAttribute(down, "title", "下へ移動 — 読み取り専用の文書です");
        await expectAttribute(wrap, "title", "Regionで囲む — 読み取り専用の文書です");
        const requests = probe.edits.length;
        const applications = probe.applications;
        await down.press("Enter");
        await wrap.press("Enter");
        await group.locator(":scope > .row").click();
        await expectAttribute(group, "aria-selected", "true");
        await expectAttribute(unwrap, "title", "Region解除 — 読み取り専用の文書です");
        await unwrap.press("Enter");
        assert.deepEqual([probe.edits.length, probe.applications, document.getText(), document.version],
            [requests, applications, original, version]);

        await chmod(file, 0o666);
        probe.reanalyze();
        await expectAttribute(unwrap, "aria-disabled", "false");
        await first.click();
        await expectAttribute(first, "aria-selected", "true");
        await expectAttribute(down, "aria-disabled", "false");
        await expectAttribute(wrap, "aria-disabled", "false");
        assert.equal(vscode.window.activeTextEditor, editor);
        await down.press("Enter");
        await page.locator(".monaco-dialog-box").getByRole("button", { name: "移動する" }).waitFor();
        assert.equal(probe.edits.length, requests + 1);
        await page.keyboard.press("Escape");
        await expectAttribute(down, "aria-disabled", "false");
        await expectFocused(down);
        await wrap.press("Enter");
        const input = page.locator(".quick-input-widget input");
        await input.waitFor();
        await input.press("Escape");
        await expectAttribute(wrap, "aria-disabled", "false");
        assert.deepEqual([probe.applications, document.getText(), document.version], [applications, original, version]);

        await chmod(file, 0o444);
        probe.holdPermission(document.uri);
        probe.reanalyze();
        assert.equal(await probe.waitPermission(), true);
        const other = await showFile(root, "WritableAfterSwitch.cs", original);
        await expectDocument(frame, "WritableAfterSwitch.cs");
        await first.click();
        await expectAttribute(first, "aria-selected", "true");
        await expectAttribute(down, "aria-disabled", "false");
        probe.releasePermission();
        await down.press("Enter");
        await page.locator(".monaco-dialog-box").getByRole("button", { name: "移動する" }).waitFor();
        assert.equal(probe.edits.at(-1)?.uri, other.document.uri.toString());
        await page.keyboard.press("Escape");
        await expectAttribute(down, "aria-disabled", "false");
        assert.deepEqual([probe.applications, other.document.getText()], [applications, original]);
        console.log("G3-D R1: same-view chmod recovery and stale permission result isolation verified with real files.");
    } finally {
        probe.releasePermission();
        await chmod(file, 0o666);
    }
}

async function verifyClearedEditStatus(page: Page, frame: Frame, root: string): Promise<void> {
    // Clear the earlier fixtures only in the isolated VS Code window.
    const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
    for (const tab of tabs) {
        if (tab.isDirty && tab.input instanceof vscode.TabInputText) {
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(tab.input.uri));
            await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor");
        } else {
            await vscode.window.tabGroups.close(tab);
        }
    }
    assert.equal(vscode.window.activeTextEditor, undefined);
    const body = frame.locator("body");
    await body.evaluate(node => {
        node.setAttribute("data-empty-edit-status", "unobserved");
        window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
            if (event.data?.state?.target === null) {
                node.setAttribute("data-empty-edit-status", event.data.editStatus ?? "");
            }
        });
    });
    const source = "class Notice {\n    void First() {}\n    void Second() {}\n}";
    const down = frame.getByRole("button", { name: "下へ移動" });
    const status = frame.locator("#edit-status");
    for (const failure of [false, true]) {
        const filename = failure ? "FailedEdit.cs" : "RejectedEdit.cs";
        const editor = await showFile(root, filename, failure ? source : "#pragma warning disable\n" + source);
        await expectDocument(frame, filename);
        if (failure) {
            await vscode.commands.executeCommand("workbench.action.files.setActiveEditorReadonlyInSession");
        }
        await item(frame, "Method First() void").click();
        await expectAttribute(down, "aria-disabled", "false");
        await down.press("Enter");
        if (failure) {
            await confirmMove(page);
        }
        const expected = failure ? "構造を更新します" : "プリプロセッサ";
        await until(async () => (await status.textContent())?.includes(expected), "the visible edit result");
        await body.evaluate(node => node.setAttribute("data-empty-edit-status", "unobserved"));
        assert.equal(editor.document.isDirty, false);
        await vscode.window.tabGroups.close(vscode.window.tabGroups.activeTabGroup.activeTab!);
        await expectDocument(frame, "");
        await expectAttribute(body, "data-empty-edit-status", "");
        assert.equal(await status.textContent(), "");
        assert.equal(await status.isHidden(), true);
        await showFile(root, failure ? "AfterFailure.cs" : "AfterRejection.cs", source);
        await item(frame, "Method First() void").waitFor();
        assert.equal(await status.textContent(), "");
        await vscode.window.tabGroups.close(vscode.window.tabGroups.activeTabGroup.activeTab!);
        await expectDocument(frame, "");
    }
    console.log("G3-D R2: target:null Host messages and Webview cleared after refusal and apply failure.");
}

export async function confirmMove(page: Page): Promise<void> {
    await page.locator(".monaco-dialog-box").getByRole("button", { name: "移動する" }).click({ timeout: 8_000 });
}

/** Gives the Undo and Redo commands to the source editor after a Webview interaction. */
export async function focusSourceEditor(page: Page): Promise<void> {
    await page.locator(".editor-instance .view-line:visible").first().click({ timeout: 10_000 });
    await page.waitForFunction(() => Boolean(document.activeElement?.closest(".editor-instance")),
        undefined, { timeout: 10_000 });
}

async function editorUndoRedo(page: Page, editor: vscode.TextEditor, before: string, after: string): Promise<void> {
    const version = editor.document.version;
    await vscode.window.showTextDocument(editor.document);
    await focusSourceEditor(page);
    await vscode.commands.executeCommand("undo");
    await until(() => editor.document.getText() === before, "single editor Undo");
    assert.ok(editor.document.version > version);
    await focusSourceEditor(page);
    await vscode.commands.executeCommand("redo");
    await until(() => editor.document.getText() === after, "editor Redo");
}

async function verifyXamlEditing(page: Page, frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const editor = await showFile(root, "Layers.xaml", '<Grid xmlns:p="urn:wpf"><p:Border/><p:Button/></Grid>');
    const border = item(frame, "Element p:Border");
    const down = frame.getByRole("button", { name: "下へ移動" });
    await border.click();
    await expectAttribute(down, "aria-disabled", "false");
    await down.press("Enter");
    const dialog = page.locator(".monaco-dialog-box");
    await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
    assert.match(await dialog.innerText(), /描画順や画面の動作/);
    await confirmMove(page);
    await until(() => editor.document.getText() === '<Grid xmlns:p="urn:wpf"><p:Button/><p:Border/></Grid>', "XAML editor swap");
    const blocked = '<Grid xmlns:p="urn:wpf"><p:Border/><p:Button><p:Button.Resources/></p:Button></Grid>';
    const next = await showFile(root, "ResourceOrder.xaml", blocked);
    await expectDocument(frame, "ResourceOrder.xaml");
    await border.click();
    await expectAttribute(border, "aria-selected", "true");
    await expectAttribute(down, "title", "下へ移動 — リソースの定義順と参照関係を保つため、この要素は移動できません");
    const requests = probe.edits.length;
    await down.press("Enter");
    assert.equal(probe.edits.length, requests);
    assert.equal(next.document.getText(), blocked);
    console.log("G2-B: real XAML warning and exchange, with alias-qualified resource definitions blocking the adjacent action.");
}

async function verifyLocalSchema(page: Page, frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    assert.equal(vscode.workspace.isTrusted, true);
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(workspace);
    const original = '<r><a/><b/></r>';
    const editor = await showFile(workspace.fsPath, "Edit.xml", original);
    const document = editor.document;
    const schema = '<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="r">'
        + '<xs:complexType><xs:sequence><xs:element name="b"/><xs:element name="a"/>'
        + '</xs:sequence></xs:complexType></xs:element></xs:schema>';
    const config = vscode.workspace.getConfiguration("csharpFileStructure", document.uri);
    const update = (value: string | undefined) => config.update("xmlSchemaPath", value, vscode.ConfigurationTarget.Workspace);
    const dialog = page.locator(".monaco-dialog-box");
    const down = frame.getByRole("button", { name: "下へ移動" });
    const status = frame.locator("#edit-status");
    const file = join(workspace.fsPath, "schema.xsd");
    const server = createServer((_request, response) => {
        requests++;
        response.end(schema);
    });
    let requests = 0;
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const endpoint = server.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    try {
        await item(frame, "Element a").click();
        await expectAttribute(down, "aria-disabled", "false");
        await mkdir(join(root, "outside"));
        await writeFile(join(root, "outside", "schema.xsd"), schema);
        await symlink(join(root, "outside"), join(workspace.fsPath, "outside"), process.platform === "win32" ? "junction" : "dir");
        await writeFile(join(workspace.fsPath, "bytes.xsd"), Buffer.from([0xC3, 0x28]));
        await writeFile(file, schema.replace("<xs:element", `<xs:include schemaLocation="http://127.0.0.1:${endpoint.port}/external.xsd"/><xs:element`));
        for (const [setting, sent] of [
            [undefined, false], ["../outside/schema.xsd", false], ["outside/schema.xsd", false],
            [join(root, "outside", "schema.xsd"), false],
            [`http://127.0.0.1:${endpoint.port}/configured.xsd`, false],
            ["bytes.xsd", false], ["schema.xsd", true],
        ] as const) {
            await update(setting);
            await down.press("Enter");
            await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
            assert.match(await dialog.innerText(), /未評価/);
            assert.equal(probe.edits.at(-1)?.xsdText !== undefined, sent);
            await page.keyboard.press("Escape");
            await expectAttribute(down, "aria-disabled", "false");
        }
        await writeFile(file, schema.replace('name="b"', 'name="c"'));
        await down.press("Enter");
        await until(async () => (await status.textContent())?.includes("XMLスキーマに適合しない"), "XSD violation refusal");
        assert.equal(await dialog.count(), 0);

        await writeFile(file, schema);
        await down.press("Enter");
        await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
        assert.match(await dialog.innerText(), /スキーマに適合/);
        await writeFile(file, schema + "\n");
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("変更されたため"), "changed schema contents");
        assert.equal(document.getText(), original);
        await expectAttribute(down, "aria-disabled", "false");
        await down.press("Enter");
        await dialog.getByRole("button", { name: "移動する" }).waitFor({ timeout: 8_000 });
        await update(undefined);
        await confirmMove(page);
        await until(async () => (await status.textContent())?.includes("変更されたため"), "changed schema configuration");
        assert.equal(document.getText(), original);
        await update("schema.xsd");
        await expectAttribute(down, "aria-disabled", "false");
        await down.press("Enter");
        await confirmMove(page);
        await until(() => document.getText() === "<r><b/><a/></r>", "schema validated swap");
        const hint = `<r xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://127.0.0.1:${endpoint.port}/hint.xsd"><a/><b/></r>`;
        const hinted = await showFile(workspace.fsPath, "IgnoredHint.xml", hint);
        await expectDocument(frame, "IgnoredHint.xml");
        await item(frame, "Element a").click();
        await expectAttribute(item(frame, "Element a"), "aria-selected", "true");
        await expectAttribute(down, "aria-disabled", "false");
        await down.press("Enter");
        await confirmMove(page);
        await until(() => hinted.document.getText() === hint.replace("<a/><b/>", "<b/><a/>"), "document schema hint ignored");
        assert.equal(requests, 0);
        console.log("G2-B/G3-C: trusted schema, invalid order, schema path/content change, outside junction, absolute/URL/traversal, invalid UTF-8, ignored hints and zero external XSD requests.");
    } finally {
        await update(undefined);
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}

async function verifySearchAndSelection(page: Page, frame: Frame, editor: vscode.TextEditor,
    probe: ReturnType<typeof observeView>): Promise<void> {
    const alpha = item(frame, "Method Alpha() void");
    const beta = item(frame, "Method Beta() void");
    const gamma = item(frame, "Method Gamma() void");
    const region = item(frame, "Region #region 日本語の処理");
    const nested = item(frame, "Region #region Nested");
    const search = frame.getByRole("textbox", { name: "構造を検索" });
    const toolbar = frame.getByRole("toolbar");
    const moveUp = toolbar.getByRole("button", { name: "上へ移動" });
    const moveDown = toolbar.getByRole("button", { name: "下へ移動" });
    const toggle = toolbar.getByRole("button", { name: "自動移動" });
    const beforeEdit = editor.document.getText();
    const selectionCount = () => frame.locator('[role="treeitem"][aria-selected="true"]').count();
    await expectAttribute(region, "aria-expanded", "true");
    await expectAttribute(nested, "aria-expanded", "true");
    assert.equal(await region.locator(":scope > .row .kind-icon").count(), 0);
    await region.locator(":scope > .row .disclosure").waitFor();
    await expectAttribute(toggle, "aria-pressed", "true");
    await toggle.locator(".codicon-target").waitFor();
    await toolbar.getByRole("button", { name: "出力…" }).locator(".codicon-export").waitFor();
    assert.equal(await region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle), "solid");
    const settings = vscode.workspace.getConfiguration("csharpFileStructure");
    const preference = settings.inspect<boolean>("showRegionFrames")?.globalValue;
    try {
        await settings.update("showRegionFrames", false, vscode.ConfigurationTarget.Global);
        await until(() => region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle === "none"), "region frames disabled");
    } finally {
        await settings.update("showRegionFrames", preference, vscode.ConfigurationTarget.Global);
    }
    await until(() => region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle === "solid"), "region frames restored");
    const workbench = vscode.workspace.getConfiguration("workbench");
    const previousColors = workbench.inspect<Record<string, string>>("colorCustomizations")?.globalValue;
    const methodIcon = alpha.locator(".kind-icon");
    const initialIconColor = await methodIcon.evaluate(node => getComputedStyle(node).color);
    try {
        await workbench.update("colorCustomizations", { ...previousColors,
            "csharpFileStructure.methodIconForeground": "#123456",
            "csharpFileStructure.nameForeground": "#234567",
            "csharpFileStructure.typeForeground": "#345678",
            "csharpFileStructure.regionForeground": "#456789",
            "csharpFileStructure.regionBorder": "#56789A",
        }, vscode.ConfigurationTarget.Global);
        await until(() => methodIcon.evaluate(node => getComputedStyle(node).color === "rgb(18, 52, 86)"), "custom icon color");
        assert.equal(await alpha.locator(".row-text").evaluate(node => getComputedStyle(node).color), "rgb(35, 69, 103)");
        assert.equal(await alpha.locator(".row-detail").evaluate(node => getComputedStyle(node).color), "rgb(52, 86, 120)");
        assert.equal(await region.locator(":scope > .row .row-text").evaluate(node => getComputedStyle(node).color), "rgb(69, 103, 137)");
        assert.equal(await region.evaluate(node => getComputedStyle(node, "::after").borderTopColor), "rgb(86, 120, 154)");
    } finally {
        await workbench.update("colorCustomizations", previousColors, vscode.ConfigurationTarget.Global);
    }
    await until(async () => await methodIcon.evaluate(node => getComputedStyle(node).color) === initialIconColor, "default icon color restored");
    await nested.locator(":scope > .row .disclosure").click();
    await region.locator(":scope > .row .disclosure").click();
    await expectAttribute(region, "aria-expanded", "false");
    await alpha.click();
    await until(() => selectionText(editor) === "Alpha", "automatic source reveal");
    await expectFocused(alpha);
    await expectAttribute(alpha, "aria-selected", "true");
    await gamma.click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
    await until(async () => await selectionCount() === 2, "non-contiguous selection");
    assert.equal(selectionText(editor), "Alpha");
    assert.match(await moveUp.getAttribute("title") ?? "", /同じ階層の連続/);
    await moveUp.click({ force: true });

    await alpha.click({ modifiers: ["Shift"] });
    await until(async () => await selectionCount() === 3, "shift-click range including Beta");
    await expectAttribute(beta, "aria-selected", "true");
    await region.locator(":scope > .row").click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
    await region.press("ArrowRight");
    await expectAttribute(region, "aria-expanded", "true");
    await expectAttribute(nested, "aria-expanded", "false");
    await region.press("ArrowRight");
    await expectFocused(nested);
    await nested.press("Space");
    await expectAttribute(nested, "aria-selected", "true");
    assert.match(await moveDown.getAttribute("title") ?? "", /同じ階層の連続/);
    await nested.press("ArrowLeft");
    await expectFocused(region);
    await region.press("ArrowLeft");
    await expectAttribute(region, "aria-expanded", "false");
    assert.equal(await nested.count(), 0);
    await region.press("Home");
    await expectFocused(item(frame, "Class Demo"));
    await item(frame, "Class Demo").press("End");
    await expectFocused(item(frame, /VeryLongSignature/));

    const cdp = await page.context().newCDPSession(page);
    await search.focus();
    await cdp.send("Input.imeSetComposition", { text: "日本語", selectionStart: 3, selectionEnd: 3 });
    assert.equal(await search.inputValue(), "日本語");
    assert.equal(await frame.locator("#match-count").isVisible(), false);
    assert.equal(await alpha.count(), 1);
    const inputEvents = probe.messages.filter(message => message.type === "filter").length;
    await search.dispatchEvent("keydown", { key: "Escape", isComposing: true });
    assert.equal(await search.inputValue(), "日本語");
    await cdp.send("Input.insertText", { text: "日本語" });
    await cdp.detach();
    await frame.getByText("一致 1 件", { exact: true }).waitFor();
    assert.equal(probe.messages.filter(message => message.type === "filter").length, inputEvents + 1);
    assert.equal(await alpha.count(), 0);
    await expectAttribute(item(frame, "Class Demo"), "aria-expanded", "true");
    assert.equal(await region.locator("mark").first().textContent(), "日本語");
    await region.locator(".disclosure").first().click();
    await nested.waitFor();
    await nested.locator(".disclosure").first().click();
    await expectAttribute(nested, "aria-expanded", "true");
    assert.deepEqual(await frame.getByRole("treeitem", { name: /Method Over/ }).evaluateAll(nodes =>
        nodes.map(node => node.getAttribute("aria-label"))), ["Method Over(int value) int", "Method Over(string value) string"]);
    await expectAttribute(moveUp, "aria-disabled", "true");
    assert.match(await moveUp.getAttribute("title") ?? "", /検索中/);
    await moveUp.click({ force: true });
    await search.press("Escape");
    await alpha.waitFor();
    await expectAttribute(alpha, "aria-selected", "false");
    await expectAttribute(region, "aria-expanded", "false");
    assert.equal(await selectionCount(), 1, "only the still-visible selected Region survives");
    assert.equal(probe.messages.some(message => ["move", "wrapRegion", "unwrapRegion", "export"].includes(message.type)), false);
    assert.equal(editor.document.getText(), beforeEdit);
    await toggle.click();
    await expectAttribute(toggle, "aria-pressed", "false");
    await toggle.locator(".codicon-circle-slash").waitFor();
    await gamma.click();
    await expectAttribute(gamma, "aria-selected", "true");
    assert.equal(selectionText(editor), "Alpha");
    await expectFocused(gamma);
    await gamma.press("Shift+ArrowUp");
    await expectAttribute(beta, "aria-selected", "true");
    await expectFocused(beta);
    await beta.press("Enter");
    assert.equal(selectionText(editor), "Alpha");
    await expectFocused(beta);
    await beta.click();
    await beta.press("Enter");
    await until(() => selectionText(editor) === "Beta", "explicit keyboard navigation");
    await until(() => frame.evaluate(() => !document.hasFocus()), "editor focus after Enter");
    await alpha.dblclick();
    await until(() => selectionText(editor) === "Alpha", "explicit double-click navigation");
    await until(() => frame.evaluate(() => !document.hasFocus()), "editor focus after double-click");
    await toggle.click();
    await expectAttribute(toggle, "aria-pressed", "true");
    console.log("G3-B: native Chromium IME composition/commit, ancestors/descendants/source order, no hidden selection restore, non-contiguous/cross-parent/filter rejection, mouse/keyboard selection and editor focus.");
}

async function verifyFollowing(frame: Frame, root: string, editor: vscode.TextEditor,
    probe: ReturnType<typeof observeView>): Promise<void> {
    const alpha = item(frame, "Method Alpha() void");
    await alpha.click();
    await expectAttribute(alpha, "aria-selected", "true");
    const oldClick = probe.messages.filter(message => message.type === "select" && message.mode === "single").at(-1);
    assert.ok(oldClick && "id" in oldClick);
    const version = editor.document.version;
    probe.hold(version + 1);
    const changed = performance.now();
    assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(0, 0), "// HeldOldVersion\n")), true);
    await frame.getByText("構造を更新中…", { exact: true }).waitFor();
    await expectAttribute(frame.getByRole("tree"), "aria-disabled", "true");
    await probe.waitHeld();
    const requested = probe.requests.find(entry => entry.snapshot.uri === editor.document.uri.toString()
        && entry.snapshot.version === version + 1);
    assert.ok(requested && requested.time - changed >= 190);
    assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(1, 0), "// NewerVersion\n")), true);
    await expectAttribute(alpha, "aria-selected", "true");
    await expectAttribute(frame.getByRole("tree"), "aria-disabled", "false");
    const beta = item(frame, "Method Beta() void");
    await beta.click();
    await expectAttribute(beta, "aria-selected", "true");
    probe.replay(oldClick);
    assert.equal(selectionText(editor), "Beta");

    await showFile(root, "Example.xaml", '<Page xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><Button x:Name="例"/></Page>');
    await item(frame, "Element Button 例").waitFor();
    assert.equal(await frame.locator("#filename-text").textContent(), "Example.xaml");
    await showFile(root, "Example.xml", '<root><entry id="First" key="隠し属性"/><entry id="Second"/></root>');
    const first = item(frame, "Element entry First");
    await first.waitFor();
    assert.equal(await frame.locator("#filename-text").textContent(), "Example.xml");
    const search = frame.getByRole("textbox", { name: "構造を検索" });
    await search.fill("隠し属性");
    await item(frame, "Element entry First · 属性 key").waitFor();
    assert.equal(await item(frame, "Element entry Second").count(), 0);
    await search.fill("不一致");
    await frame.getByText("一致する項目がありません（0件）", { exact: true }).waitFor();
    await frame.getByRole("button", { name: "検索をクリア" }).click();
    await first.waitFor();
    await showFile(root, "Unsupported.txt", "not source");
    await frame.getByRole("status").getByText("このファイル形式は対象外です", { exact: true }).waitFor();
    await frame.locator("#status-icon.codicon-circle-slash").waitFor();
    await probe.release();
    await expectAttribute(frame.locator("#tree"), "hidden", "");
    assert.equal(await frame.locator("#filename-text").textContent(), "Unsupported.txt");
    editor = await vscode.window.showTextDocument(editor.document);
    await alpha.waitFor();
    await expectAttribute(alpha, "aria-selected", "false");
    await expectAttribute(item(frame, "Region #region 日本語の処理"), "aria-expanded", "false");

    await vscode.commands.executeCommand("workbench.action.closeSidebar");
    const beforeHidden = probe.requests.length;
    assert.equal(await editor.edit(builder => builder.insert(new vscode.Position(0, 0), "// Hidden\n")), true);
    await delay(275);
    assert.equal(probe.requests.length, beforeHidden);
    await vscode.commands.executeCommand(showStructureCommandId);
    await until(() => probe.requests.some(entry => entry.snapshot.text.startsWith("// Hidden\n")), "latest text after redisplay");
    console.log(`G3-B: C#/XAML/XML/unsupported, same-document reconciliation, stale node request/late real response, hidden suppression and visible resume (debounce ${Math.round(requested.time - changed)} ms).`);
}

async function verifyLayout(page: Page, editor: vscode.TextEditor): Promise<Frame> {
    // Redisplaying the sidebar may recreate the inner document.
    const frame = await until(async () => {
        for (const candidate of page.frames()) {
            if (await candidate.getByRole("tree").count().catch(() => 0)) {
                return candidate;
            }
        }
        return undefined;
    }, "structure view after redisplay");
    const parent = frame.parentFrame();
    assert.ok(parent);
    const theme = vscode.workspace.getConfiguration("workbench");
    const profile = process.env.CSHARP_FILE_STRUCTURE_PROFILE_ROOT;
    const completed: { theme: string; width: number; status: string }[] = [];
    const themes = [["Light Modern", "vscode-light"], ["Dark Modern", "vscode-dark"],
        ["Default High Contrast", "vscode-high-contrast"]] as const;
    await expectAttribute(frame.getByRole("tree"), "aria-disabled", "false");
    for (const [name, className] of themes) {
        await theme.update("colorTheme", name, vscode.ConfigurationTarget.Global);
        await until(() => frame.evaluate(value => document.body.classList.contains(value), className), name);
        for (const width of [240, 400]) {
            // Constrain the actual Webview content frame to the exact CSS width under test.
            await parent.locator("#active-frame").evaluate((node, value) => { node.style.width = `${value}px`; }, width);
            await until(() => frame.evaluate(value => innerWidth === value, width), `a ${width}-pixel Webview viewport`);
            const longRow = item(frame, /VeryLongSignature/);
            const expand = frame.getByRole("button", { name: "全展開" });
            const collapse = frame.getByRole("button", { name: "全折りたたみ" });
            const move = frame.getByRole("button", { name: "上へ移動" });
            const search = frame.getByRole("textbox", { name: "構造を検索" });
            const tree = frame.getByRole("tree", { name: "構造" });
            await expand.focus();
            await expand.press("ArrowRight");
            await expectFocused(collapse);
            await collapse.press("ArrowRight");
            await expectFocused(move);
            await expectAttribute(move, "aria-disabled", "true");
            await expectAttribute(move, "aria-describedby", "moveUp-reason");
            assert.match(await frame.locator("#toolbar-reason").innerText(), /選択/);
            await move.press("Tab");
            await expectFocused(search);
            await search.press("Shift+Tab");
            await expectFocused(move);
            await move.press("Tab");
            await expectFocused(search);
            await search.press("Tab");
            await expectFocused(item(frame, "Class Demo"));
            await item(frame, "Class Demo").press("End");
            await expectFocused(longRow);
            const measurement = await frame.evaluate(async () => {
                await document.fonts.ready;
                const label = document.activeElement?.querySelector<HTMLElement>(".row-text");
                const line = label?.closest(".row");
                const icon = line?.querySelector(".codicon:not(.disclosure)");
                const outline = line ? getComputedStyle(line).outlineStyle : "none";
                const buttonsFit = [...document.querySelectorAll("#toolbar button, #search, #clear")].every(button => {
                    const box = button.getBoundingClientRect();
                    return box.left >= 0 && box.right <= innerWidth;
                });
                return { width: innerWidth, buttonsFit, overflow: document.documentElement.scrollWidth,
                    truncated: Boolean(label && label.scrollWidth > label.clientWidth), outline,
                    bodyBackground: getComputedStyle(document.documentElement).backgroundColor,
                    codicon: icon && getComputedStyle(icon, "::before").content,
                    fontFamily: icon && getComputedStyle(icon).fontFamily, font: document.fonts.check("16px codicon") };
            });
            assert.equal(measurement.width, width);
            assert.equal(measurement.buttonsFit, true);
            assert.equal(measurement.overflow, width);
            assert.equal(measurement.truncated, true);
            assert.equal(measurement.outline, "solid");
            assert.equal(measurement.font, true);
            assert.match(measurement.fontFamily ?? "", /codicon/);
            assert.notEqual(measurement.codicon, "none");
            assert.notEqual(measurement.bodyBackground, "rgba(0, 0, 0, 0)");
            await expectAttribute(tree, "aria-multiselectable", "true");
            await expectAttribute(longRow, "aria-level", "2");
            await expectAttribute(longRow, "aria-selected", "false");
            await expectAttribute(item(frame, "Class Demo"), "aria-expanded", "true");
            const gamma = item(frame, "Method Gamma() void");
            await page.keyboard.press("ArrowUp");
            await expectFocused(gamma);
            await page.keyboard.press("Space");
            await expectAttribute(gamma, "aria-selected", "true");
            await page.keyboard.press("Shift+Tab");
            await expectFocused(search);
            await page.keyboard.press("Shift+Tab");
            await expectFocused(move);
            await expectAttribute(move, "aria-disabled", "false");

            const beforeCancel = editor.document.version;
            await page.keyboard.press("Enter");
            const dialog = page.locator(".monaco-dialog-box");
            const confirm = dialog.getByRole("button", { name: "移動する", exact: true });
            const cancel = dialog.getByRole("button", { name: /^(Cancel|キャンセル)$/ });
            await confirm.waitFor({ timeout: 8_000 });
            assert.match(await dialog.innerText(), /選択1件を上へ移動しますか/);
            assert.match(await dialog.innerText(), /宣言順が変わります/);
            for (let tab = 0; tab < 6 && !await cancel.evaluate(node => node === document.activeElement); tab++) {
                await page.keyboard.press("Tab");
            }
            await expectFocused(cancel);
            await page.keyboard.press("Enter");
            await dialog.waitFor({ state: "hidden" });
            await expectFocused(move);
            assert.equal(editor.document.version, beforeCancel);
            await page.keyboard.press("Tab");
            await expectFocused(search);
            await page.keyboard.press("Tab");
            await expectFocused(gamma);
            await page.keyboard.press("Space");
            await expectAttribute(gamma, "aria-selected", "false");
            await page.keyboard.press("Home");
            await expectFocused(item(frame, "Class Demo"));
            assert.match(editor.document.getText(), /VeryLongSignature/);
            completed.push({ theme: name, width, status: "pass" });
            if (profile) {
                await writeFile(join(profile, "g3-f.json"), JSON.stringify({
                    sha: process.env.CSHARP_FILE_STRUCTURE_SHA, cases: completed, status: completed.length === 6 ? "pass" : "incomplete",
                }, null, 2));
            }
            console.log(`G3-F: ${className}, ${width}px, toolbar, search, tree, confirmation, cancellation and focus verified.`);
        }
    }
    const root = item(frame, "Class Demo");
    const region = item(frame, "Region #region 日本語の処理");
    await frame.getByRole("button", { name: "全展開" }).press("Enter");
    await expectAttribute(region, "aria-expanded", "true");
    await expectAttribute(item(frame, "Region #region Nested"), "aria-expanded", "true");
    await frame.getByRole("button", { name: "全折りたたみ" }).press("Enter");
    await expectAttribute(root, "aria-expanded", "false");
    assert.equal(await region.count(), 0);
    console.log("G3-B/G3-F: keyboard expand-all and collapse-all updated the real tree and ARIA.");
    return frame;
}

async function verifyReadonlySetting(frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const filename = "ConfiguredReadonly.cs";
    const source = "class ConfiguredReadonly { void First() {} void Second() {} }";
    const configuration = vscode.workspace.getConfiguration("files");
    const target = vscode.ConfigurationTarget.Global;
    const include = { "**/ConfiguredReadonly.cs": true };
    const reason = "読み取り専用の文書です";
    await configuration.update("readonlyInclude", include, target);
    try {
        const editor = await showFile(root, filename, source);
        await access(editor.document.uri.fsPath, constants.W_OK);
        const stat = await vscode.workspace.fs.stat(editor.document.uri);
        assert.equal((stat.permissions ?? 0) & vscode.FilePermission.Readonly, 0);
        const selected = item(frame, "Method First() void");
        await selected.click();
        await expectAttribute(selected, "aria-selected", "true");
        const move = frame.getByRole("button", { name: "下へ移動" });
        await expectAttribute(move, "aria-disabled", "true");
        await expectAttribute(move, "title", `下へ移動 — ${reason}`);
        await expectAttribute(move, "aria-describedby", "moveDown-reason");
        assert.equal(await frame.locator("#moveDown-reason").textContent(), reason);
        await move.focus();
        await expectFocused(move);
        assert.equal(await frame.locator("#toolbar-reason").innerText(), reason);
        const requestCount = probe.messages.length;
        await move.press("Enter");
        assert.equal(probe.messages.slice(requestCount).some(message => message.type === "move"), false);

        // The open document reflects configuration changes without a file switch or a text edit.
        await configuration.update("readonlyExclude", include, target);
        await expectAttribute(move, "title", "下へ移動");
        await configuration.update("readonlyExclude", undefined, target);
        await expectAttribute(move, "title", `下へ移動 — ${reason}`);
        assert.equal(editor.document.getText(), source);
        assert.equal(editor.document.isDirty, false);
        console.log("R1/G3-F: writable C# file marked read-only by files.readonlyInclude; pointer, keyboard, ARIA and live exclusion verified.");
    } finally {
        await configuration.update("readonlyExclude", undefined, target);
        await configuration.update("readonlyInclude", undefined, target);
    }
}

async function showFile(root: string, name: string, contents: string): Promise<vscode.TextEditor> {
    const uri = vscode.Uri.file(join(root, name));
    await vscode.workspace.fs.writeFile(uri, Buffer.from(contents, "utf8"));
    return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
}

function item(frame: Frame, name: string | RegExp) {
    return frame.getByRole("treeitem", { name, exact: typeof name === "string" });
}

function selectionText(editor: vscode.TextEditor): string {
    return editor.document.getText(editor.selection);
}

async function expectAttribute(locator: ReturnType<Frame["locator"]>, name: string, value: string): Promise<void> {
    await until(async () => await locator.getAttribute(name, { timeout: 1000 }).catch(() => null) === value,
        `${locator.toString()} ${name}=${value}`);
}

async function expectFocused(locator: ReturnType<Frame["locator"]>): Promise<void> {
    await until(() => locator.evaluate(node => node === document.activeElement && document.hasFocus(), undefined, { timeout: 1000 })
        .catch(() => false), `focus on ${locator.toString()}`);
}

async function expectDocument(frame: Frame, filename: string): Promise<void> {
    await until(async () => await frame.locator("#filename-text").textContent({ timeout: 1000 }) === filename,
        `active structure document ${filename}`);
}

async function until<T>(check: () => T | Promise<T>, description: string): Promise<NonNullable<T>> {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
        const value = await check();
        if (value) {
            return value;
        }
        await delay(25);
    }
    throw new Error(`Timed out waiting for ${description}.`);
}
