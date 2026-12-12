import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { access, chmod, writeFile } from "node:fs/promises";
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
            assert.equal(vscode.workspace.isTrusted, false);
            await verifyAdjacentSelection(frame, root, probe);
            return;
        }
        try {
            await item(frame, "Class Demo").waitFor();
            await verifyColorPicker(frame);
            await verifyColorSettings(page, frame, codeEditor.document);
            await verifySearchAndSelection(page, frame, codeEditor, probe);
            await verifyFollowing(frame, root, codeEditor, probe);
            const currentFrame = await verifyLayout(page, codeEditor);
            await verifyReadonlySetting(currentFrame, root, probe);
            await verifyEditing(page, currentFrame, root, probe);
            await verifyAdjacentSelection(currentFrame, root, probe);
            await verifyClearedEditStatus(page, currentFrame, root);
            await verifyUnicodeSearch(currentFrame, root);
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

async function verifyUnicodeSearch(frame: Frame, root: string): Promise<void> {
    await showFile(root, "UnicodeSearch.cs", "class UnicodeSearch { void İstanbulThing() {} }");
    const row = item(frame, "Method İstanbulThing() void");
    await row.waitFor();
    const search = frame.getByRole("textbox", { name: "Search structure" });

    for (const query of ["Thing", "İ"]) {
        await search.fill(query);
        const highlight = row.locator("mark").filter({ hasText: query });
        await highlight.waitFor();
        assert.equal(await highlight.textContent(), query);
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

async function verifyEditing(page: Page, frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const original = "class Editing {\n    void First() {}\n    void Second() {}\n    void Third() {}\n}";
    const editor = await showFile(root, "Editing.cs", original);
    await expectDocument(frame, "Editing.cs");
    const document = editor.document;
    const first = item(frame, "Method First() void");
    const second = item(frame, "Method Second() void");
    const status = frame.locator("#edit-status");
    const originalVersion = document.version;
    const wrap = frame.getByRole("button", { name: "Wrap in Region" });
    const name = page.locator(".quick-input-widget input");

    await first.click();
    await expectAttribute(wrap, "aria-disabled", "false");
    await wrap.press("Enter");
    await name.waitFor({ timeout: 8_000 });
    await name.press("Escape");
    await name.waitFor({ state: "hidden" });
    assert.deepEqual([document.getText(), document.version], [original, originalVersion]);

    await expectAttribute(wrap, "aria-disabled", "false");
    await wrap.press("Enter");
    await name.waitFor({ timeout: 8_000 });
    const concurrentText = original + "\n// concurrent edit";
    assert.equal(await editor.edit(builder => builder.insert(document.positionAt(original.length), "\n// concurrent edit")), true);
    await name.fill("Stale");
    await name.press("Enter");
    await until(async () => (await status.textContent())?.includes("The document or selection changed"), "stale Region plan");
    assert.equal(document.getText(), concurrentText);
    await focusSourceEditor(page);
    await vscode.commands.executeCommand("undo");
    await until(() => document.getText() === original, "undo concurrent edit");

    await first.click();
    await second.click({ modifiers: ["Shift"] });
    await expectAttribute(first, "aria-selected", "true");
    await expectAttribute(second, "aria-selected", "true");
    await expectAttribute(wrap, "aria-disabled", "false");
    const applications = probe.applications;
    await wrap.press("Enter");
    await name.waitFor({ timeout: 8_000 });
    const request = probe.messages.filter(message => message.type === "wrapRegion").at(-1);
    assert.ok(request);
    probe.replay(request);
    await name.fill("   ");
    await name.press("Enter");
    await name.waitFor({ timeout: 8_000 });
    assert.equal(document.getText(), original);
    await name.fill("  Group  ");
    await name.press("Enter");
    const wrapped = "class Editing {\n    #region Group\n    void First() {}\n    void Second() {}\n    #endregion\n    void Third() {}\n}";
    await until(() => document.getText() === wrapped, "wrapped editor text");
    assert.equal(probe.applications, applications + 1);
    const group = item(frame, "Region #region Group");
    await group.locator(":scope > .row").click();
    const unwrap = frame.getByRole("button", { name: "Unwrap Region" });
    await expectAttribute(unwrap, "aria-disabled", "false");
    const extra = "\n// overlapping editor action";
    probe.competeAfterApply(async () => {
        assert.equal(document.getText(), original);
        assert.equal(await editor.edit(builder => builder.insert(document.positionAt(original.length), extra)), true);
    });
    await unwrap.press("Enter");
    await until(async () => (await status.textContent())?.includes("Refreshing the structure"), "post-apply verification failure");
    assert.equal(document.getText(), original + extra);
    await focusSourceEditor(page);
    await vscode.commands.executeCommand("undo");
    await until(() => document.getText() === original, "undo the overlapping editor action");
    await vscode.commands.executeCommand("undo");
    await until(() => document.getText() === wrapped, "undo the overlapping Region edit");

    await group.locator(":scope > .row").click();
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
    await until(() => document.getText() === original, "undo the Region redo");

    await verifyFilePermissionRecovery(frame, root, probe);
    console.log("G3-D: Region validation, cancellation, stale edit, wrap/unwrap and Undo/Redo.");
}

async function verifyFilePermissionRecovery(frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const filename = "FilePermission.cs";
    const path = join(root, filename);
    const source = "class FilePermission { void First() {} void Second() {} }";
    const first = item(frame, "Method First() void");
    const second = item(frame, "Method Second() void");
    const wrap = frame.getByRole("button", { name: "Wrap in Region" });
    const next = frame.getByRole("button", { name: "Next Item" });
    await writeFile(path, source);
    await chmod(path, 0o444);
    try {
        const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(path)));
        await expectDocument(frame, filename);
        await first.click();
        await expectAttribute(wrap, "title", "Wrap in Region — This document is read-only.");
        await expectAttribute(next, "aria-disabled", "false");
        await next.press("Enter");
        await expectAttribute(second, "aria-selected", "true");
        assert.equal(editor.document.getText(), source);
        await chmod(path, 0o666);
        probe.reanalyze();
        await expectAttribute(wrap, "aria-disabled", "false");

        await chmod(path, 0o444);
        probe.holdPermission(editor.document.uri);
        probe.reanalyze();
        assert.equal(await probe.waitPermission(), true);
        const other = await showFile(root, "WritableAfterSwitch.cs", source);
        await expectDocument(frame, "WritableAfterSwitch.cs");
        await first.click();
        await expectAttribute(wrap, "aria-disabled", "false");
        probe.releasePermission();
        await next.press("Enter");
        await expectAttribute(second, "aria-selected", "true");
        await expectAttribute(wrap, "aria-disabled", "false");
        assert.equal(other.document.getText(), source);
    } finally {
        probe.releasePermission();
        await chmod(path, 0o666);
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
    const wrap = frame.getByRole("button", { name: "Wrap in Region" });
    const status = frame.locator("#edit-status");
    for (const failure of [false, true]) {
        const filename = failure ? "FailedEdit.cs" : "RejectedEdit.cs";
        const editor = await showFile(root, filename, failure ? source : "#pragma warning disable\n" + source);
        await expectDocument(frame, filename);
        if (failure) {
            await vscode.commands.executeCommand("workbench.action.files.setActiveEditorReadonlyInSession");
        }
        await item(frame, "Method First() void").click();
        await expectAttribute(wrap, "aria-disabled", "false");
        await wrap.press("Enter");
        const name = page.locator(".quick-input-widget input");
        await name.fill("Region");
        await name.press("Enter");
        const expected = failure ? "Refreshing the structure" : "preprocessor directives";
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

async function verifyAdjacentSelection(frame: Frame, root: string, probe: ReturnType<typeof observeView>): Promise<void> {
    const cases = [
        ["Selection.cs", "class Selection { int first; int second; }", "Field first int", "Field second int"],
        ["Selection.xaml", "<Root><First/><Second/></Root>", "Element First", "Element Second"],
        ["Selection.xml", "<root><first/><second/></root>", "Element first", "Element second"],
    ] as const;
    const previous = frame.getByRole("button", { name: "Previous Item" });
    const next = frame.getByRole("button", { name: "Next Item" });
    const automatic = frame.getByRole("button", { name: "Auto Navigate" });
    const search = frame.getByRole("textbox", { name: "Search structure" });
    for (const [filename, text, firstLabel, secondLabel] of cases) {
        const editor = await showFile(root, filename, text);
        await expectDocument(frame, filename);
        const version = editor.document.version;
        const requests = probe.edits.length;
        const first = item(frame, firstLabel);
        const second = item(frame, secondLabel);
        await first.click();
        const sourceSelection = selectionText(editor);
        assert.equal(sourceSelection, firstLabel.split(" ")[1]);
        await next.press("Enter");
        await expectAttribute(second, "aria-selected", "true");
        assert.equal(selectionText(editor), secondLabel.split(" ")[1]);
        await expectAttribute(first, "aria-selected", "false");
        await expectFocused(next);
        await expectAttribute(next, "aria-disabled", "true");
        await previous.press("Enter");
        await expectAttribute(first, "aria-selected", "true");
        assert.equal(selectionText(editor), sourceSelection);

        await automatic.press("Enter");
        await expectAttribute(automatic, "aria-pressed", "false");
        await next.press("Enter");
        await expectAttribute(second, "aria-selected", "true");
        assert.equal(selectionText(editor), sourceSelection);
        await automatic.press("Enter");
        await expectAttribute(automatic, "aria-pressed", "true");
        await previous.press("Enter");
        await expectAttribute(first, "aria-selected", "true");

        await search.fill(secondLabel.includes("Second") ? "Second" : "second");
        await first.waitFor({ state: "hidden" });
        await second.waitFor();
        await next.press("Enter");
        await expectAttribute(frame.getByRole("treeitem").first(), "aria-selected", "true");
        await next.press("Enter");
        await expectAttribute(second, "aria-selected", "true");
        assert.equal(selectionText(editor), secondLabel.split(" ")[1]);
        assert.deepEqual([editor.document.getText(), editor.document.version, probe.edits.length], [text, version, requests]);
        await search.fill("");
    }
}

async function verifySearchAndSelection(page: Page, frame: Frame, editor: vscode.TextEditor,
    probe: ReturnType<typeof observeView>): Promise<void> {
    const alpha = item(frame, "Method Alpha() void");
    const beta = item(frame, "Method Beta() void");
    const gamma = item(frame, "Method Gamma() void");
    const region = item(frame, "Region #region 日本語の処理");
    const nested = item(frame, "Region #region Nested");
    const search = frame.getByRole("textbox", { name: "Search structure" });
    const toolbar = frame.getByRole("toolbar");
    const toggle = toolbar.getByRole("button", { name: "Auto Navigate" });
    const beforeEdit = editor.document.getText();
    const selectionCount = () => frame.locator('[role="treeitem"][aria-selected="true"]').count();
    await expectAttribute(region, "aria-expanded", "true");
    await expectAttribute(nested, "aria-expanded", "true");
    assert.equal(await region.locator(":scope > .row .kind-icon").count(), 0);
    await region.locator(":scope > .row .disclosure").waitFor();
    await expectAttribute(toggle, "aria-pressed", "true");
    await toggle.locator(".codicon-go-to-file").waitFor();
    await toolbar.getByRole("button", { name: "Export…" }).locator(".codicon-share").waitFor();
    const toolbarGlyphs = await toolbar.locator("button > .codicon").evaluateAll(nodes =>
        nodes.map(node => getComputedStyle(node, "::before").content));
    assert.equal(toolbarGlyphs.length, 9);
    assert.ok(toolbarGlyphs.every(glyph => glyph !== "none" && glyph !== "normal" && glyph !== '""'));
    assert.equal(new Set(toolbarGlyphs).size, toolbarGlyphs.length);
    assert.equal(await region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle), "none");
    const settings = vscode.workspace.getConfiguration("csharpFileStructure");
    const preference = settings.inspect<boolean>("showRegionFrames")?.globalValue;
    const methodIcon = alpha.locator(".kind-icon");
    const initialIconColor = await methodIcon.evaluate(node => getComputedStyle(node).color);
    const customColors = [
        ["colors.methodIconForeground", "#123456"],
        ["colors.nameForeground", "#234567"],
        ["colors.typeForeground", "#345678"],
        ["colors.regionForeground", "#456789"],
        ["colors.regionBorder", "#56789A"],
    ] as const;
    const previousColors = customColors.map(([key]) => settings.inspect<string>(key)?.globalValue);
    try {
        await settings.update("showRegionFrames", true, vscode.ConfigurationTarget.Global);
        await until(() => region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle === "solid"), "region frames enabled");
        for (const [key, value] of customColors) {
            await settings.update(key, value, vscode.ConfigurationTarget.Global);
        }
        await until(() => methodIcon.evaluate(node => getComputedStyle(node).color === "rgb(18, 52, 86)"), "custom icon color");
        await until(() => region.evaluate(node => getComputedStyle(node, "::after").borderTopColor === "rgb(86, 120, 154)"), "custom region border");
        assert.equal(await alpha.locator(".row-text").evaluate(node => getComputedStyle(node).color), "rgb(35, 69, 103)");
        assert.equal(await alpha.locator(".row-detail").evaluate(node => getComputedStyle(node).color), "rgb(52, 86, 120)");
        assert.equal(await region.locator(":scope > .row .row-text").evaluate(node => getComputedStyle(node).color), "rgb(69, 103, 137)");
    } finally {
        for (const [index, [key]] of customColors.entries()) {
            await settings.update(key, previousColors[index], vscode.ConfigurationTarget.Global);
        }
        await settings.update("showRegionFrames", preference, vscode.ConfigurationTarget.Global);
    }
    await until(() => region.evaluate(node => getComputedStyle(node, "::after").borderTopStyle === "none"), "region frames restored off");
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
    await frame.getByText("1 match", { exact: true }).waitFor();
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
    await search.press("Escape");
    await alpha.waitFor();
    await expectAttribute(alpha, "aria-selected", "false");
    await expectAttribute(region, "aria-expanded", "false");
    assert.equal(await selectionCount(), 1, "only the still-visible selected Region survives");
    assert.equal(probe.messages.some(message => ["wrapRegion", "unwrapRegion", "export"].includes(message.type)), false);
    assert.equal(editor.document.getText(), beforeEdit);
    await toggle.click();
    await expectAttribute(toggle, "aria-pressed", "false");
    await toggle.locator(".codicon-list-selection").waitFor();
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

async function verifyColorPicker(frame: Frame): Promise<void> {
    const pickerButton = frame.getByRole("button", { name: "Color Settings" });
    const dialog = frame.getByRole("dialog", { name: "Color Settings" });
    const icon = item(frame, "Method Alpha() void").locator(".kind-icon");
    const themeColor = await icon.evaluate(node => getComputedStyle(node).color);
    const setting = () => vscode.workspace.getConfiguration("csharpFileStructure").get<string>("colors.methodIconForeground");
    await pickerButton.press("Enter");
    const target = dialog.getByLabel("Target");
    await expectFocused(target);
    assert.equal(await target.locator("option").count(), 8);
    await target.selectOption("methodIconForeground");
    const color = dialog.locator('input[type="color"]');
    const reset = dialog.getByRole("button", { name: "Reset to Theme Color" });
    assert.equal(await reset.isDisabled(), true);
    await color.fill("#2468ac");
    await until(() => setting() === "#2468ac", "picker value saved to extension settings");
    await until(() => icon.evaluate(node => getComputedStyle(node).color === "rgb(36, 104, 172)"), "picker color applied");
    await reset.click();
    await until(() => setting() === "", "picker reset to theme");
    await until(async () => await icon.evaluate(node => getComputedStyle(node).color) === themeColor, "picker theme color restored");
    await dialog.getByRole("button", { name: "Close" }).click();
    await dialog.waitFor({ state: "hidden" });
    await expectFocused(pickerButton);
}

async function verifyColorSettings(page: Page, frame: Frame, document: vscode.TextDocument): Promise<void> {
    const key = "colors.methodIconForeground";
    const readSetting = () => vscode.workspace.getConfiguration("csharpFileStructure").get<string>(key);
    const icon = item(frame, "Method Alpha() void").locator(".kind-icon");
    const previous = await icon.evaluate(node => getComputedStyle(node).color);
    const setInSettings = async (value: string): Promise<void> => {
        await vscode.commands.executeCommand("workbench.action.openSettings", `@id:csharpFileStructure.${key}`);
        const field = page.locator(".settings-editor .setting-item input:visible");
        await field.fill(value);
        await field.press("Tab");
        await until(() => readSetting() === value, "color value saved from the Settings editor");
        await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
        await vscode.window.showTextDocument(document);
    };
    await setInSettings("#2468AC");
    await until(() => icon.evaluate(node => getComputedStyle(node).color === "rgb(36, 104, 172)"), "color applied from the Settings editor");
    await setInSettings("");
    await until(async () => await icon.evaluate(node => getComputedStyle(node).color) === previous, "theme color restored from the Settings editor");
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
    await frame.getByText("Updating structure…", { exact: true }).waitFor();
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
    const search = frame.getByRole("textbox", { name: "Search structure" });
    await search.fill("隠し属性");
    await item(frame, "Element entry First · Attribute key").waitFor();
    assert.equal(await item(frame, "Element entry Second").count(), 0);
    await search.fill("不一致");
    await frame.getByText("No matching items.", { exact: true }).waitFor();
    await frame.getByRole("button", { name: "Clear Search" }).click();
    await first.waitFor();
    await showFile(root, "Unsupported.txt", "not source");
    await frame.getByRole("status").getByText("This file type is not supported.", { exact: true }).waitFor();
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
            const expand = frame.getByRole("button", { name: "Expand All" });
            const collapse = frame.getByRole("button", { name: "Collapse All" });
            const previous = frame.getByRole("button", { name: "Previous Item" });
            const search = frame.getByRole("textbox", { name: "Search structure" });
            const tree = frame.getByRole("tree", { name: "Structure" });
            await expand.focus();
            await expand.press("ArrowRight");
            await expectFocused(collapse);
            await collapse.press("ArrowRight");
            await expectFocused(previous);
            await expectAttribute(previous, "aria-describedby", "previousItem-reason");
            await previous.press("Tab");
            await expectFocused(search);
            await search.press("Shift+Tab");
            await expectFocused(previous);
            await previous.press("Tab");
            await expectFocused(search);
            await search.press("Tab");
            await page.keyboard.press("End");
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
            await expectFocused(previous);
            await expectAttribute(previous, "aria-disabled", "false");

            const version = editor.document.version;
            await page.keyboard.press("Enter");
            const beta = item(frame, "Method Beta() void");
            await expectAttribute(beta, "aria-selected", "true");
            await expectFocused(previous);
            assert.equal(editor.document.version, version);
            await page.keyboard.press("Tab");
            await expectFocused(search);
            await page.keyboard.press("Tab");
            await expectFocused(beta);
            await page.keyboard.press("Space");
            await expectAttribute(beta, "aria-selected", "false");
            await page.keyboard.press("Home");
            await expectFocused(item(frame, "Class Demo"));
            assert.match(editor.document.getText(), /VeryLongSignature/);
            completed.push({ theme: name, width, status: "pass" });
            if (profile) {
                await writeFile(join(profile, "g3-f.json"), JSON.stringify({
                    sha: process.env.CSHARP_FILE_STRUCTURE_SHA, cases: completed, status: completed.length === 6 ? "pass" : "incomplete",
                }, null, 2));
            }
            console.log(`G3-F: ${className}, ${width}px, toolbar, search, tree, adjacent selection and focus verified.`);
        }
    }
    const root = item(frame, "Class Demo");
    const region = item(frame, "Region #region 日本語の処理");
    await frame.getByRole("button", { name: "Expand All" }).press("Enter");
    await expectAttribute(region, "aria-expanded", "true");
    await expectAttribute(item(frame, "Region #region Nested"), "aria-expanded", "true");
    await frame.getByRole("button", { name: "Collapse All" }).press("Enter");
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
    const reason = "This document is read-only.";
    await configuration.update("readonlyInclude", include, target);
    try {
        const editor = await showFile(root, filename, source);
        await access(editor.document.uri.fsPath, constants.W_OK);
        const stat = await vscode.workspace.fs.stat(editor.document.uri);
        assert.equal((stat.permissions ?? 0) & vscode.FilePermission.Readonly, 0);
        const selected = item(frame, "Method First() void");
        await selected.click();
        await expectAttribute(selected, "aria-selected", "true");
        const wrap = frame.getByRole("button", { name: "Wrap in Region" });
        await expectAttribute(wrap, "aria-disabled", "true");
        await expectAttribute(wrap, "title", `Wrap in Region — ${reason}`);
        await expectAttribute(wrap, "aria-describedby", "wrapRegion-reason");
        assert.equal(await frame.locator("#wrapRegion-reason").textContent(), reason);
        await wrap.focus();
        await expectFocused(wrap);
        assert.equal(await frame.locator("#toolbar-reason").innerText(), reason);
        const requestCount = probe.messages.length;
        await wrap.press("Enter");
        assert.equal(probe.messages.slice(requestCount).some(message => message.type === "wrapRegion"), false);

        // The open document reflects configuration changes without a file switch or a text edit.
        await configuration.update("readonlyExclude", include, target);
        await expectAttribute(wrap, "title", "Wrap in Region");
        await configuration.update("readonlyExclude", undefined, target);
        await expectAttribute(wrap, "title", `Wrap in Region — ${reason}`);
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
