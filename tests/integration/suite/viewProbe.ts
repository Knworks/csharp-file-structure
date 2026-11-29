import assert from "node:assert/strict";
import { constants, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import type { Frame, Page } from "playwright-core";
import * as vscode from "vscode";
import { showStructureCommandId } from "../../../src/identifiers";
import type { DocumentSnapshot } from "../../../src/models/analysis";
import type { ViewMessage } from "../../../src/models/viewProtocol";

type Receiver = { receive(value: unknown): void };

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
    const analyze = AnalyzerClient.prototype.analyze;
    const messages: ViewMessage[] = [];
    const requests: { snapshot: DocumentSnapshot; time: number }[] = [];
    let instance: Receiver | undefined;
    let holdVersion: number | undefined;
    let releaseResponse: (() => void) | undefined;
    let heldDelivered = false;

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
    return {
        messages, requests,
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
            AnalyzerClient.prototype.analyze = analyze;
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
    const portPath = process.env.CSHARP_FILE_STRUCTURE_CDP_PORT_FILE;
    const root = process.env.CSHARP_FILE_STRUCTURE_PROFILE_ROOT;
    const settingsPath = process.env.CSHARP_FILE_STRUCTURE_TEST_SETTINGS;
    assert.ok(portPath && root && settingsPath);
    const port = await until(() => {
        try { return readFileSync(portPath, "utf8"); } catch { return undefined; }
    }, "test-only loopback CDP endpoint");
    assert.match(port, /^\d+$/);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
        const codeEditor = await showFile(root, "VeryLongFileNameThatMustKeepItsSuffixVisibleInTheStructureView.cs", code);
        await vscode.commands.executeCommand(showStructureCommandId);
        const [page, frame] = await until(async () => {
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
        try {
            await item(frame, "Class Demo").waitFor();
            await verifySearchAndSelection(page, frame, codeEditor, probe);
            await verifyFollowing(frame, root, codeEditor, probe);
            const currentFrame = await verifyLayout(page, codeEditor);
            await verifyReadonlySetting(currentFrame, root, probe);
            const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
            assert.equal(settings["csharpFileStructure.autoNavigate"], true);
            assert.equal(vscode.workspace.getConfiguration("csharpFileStructure").inspect("autoNavigate")?.workspaceValue, undefined);
            console.log(`G3-B: global autoNavigate persisted in the isolated profile (${vscode.version}, Playwright 1.65.1).`);
        } catch (error) {
            console.error("View state at failure:", await frame.locator("body").innerText().catch(() => "(frame unavailable)"));
            console.error("Recent view events:", probe.messages.slice(-8));
            throw error;
        }
    } finally {
        await browser.close();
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
    const toggle = toolbar.getByRole("button", { name: /^自動移動 / });
    const beforeEdit = editor.document.getText();
    const selectionCount = () => frame.locator('[role="treeitem"][aria-selected="true"]').count();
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
    await region.click({ modifiers: [process.platform === "darwin" ? "Meta" : "Control"] });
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
            await longRow.press("Home");
            await expectFocused(item(frame, "Class Demo"));
            assert.match(editor.document.getText(), /VeryLongSignature/);
            console.log(`G3-F: ${className}, ${width}px, ${measurement.bodyBackground}, toolbar/Tab/tree/ARIA/focus/truncation/font verified.`);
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
        await expectAttribute(move, "title", "下へ移動 — 編集機能は準備中です");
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
