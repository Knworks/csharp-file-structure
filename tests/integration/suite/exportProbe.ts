import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import type { Frame, Page } from "playwright-core";
import * as vscode from "vscode";
import type { ViewMessage } from "../../../src/models/viewProtocol";

const runProcess = promisify(execFile);
const filename = "Output&𠮷.cs";
const source = [
    "class Demo {", "#region Pick <b>&\"'𠮷\u0001",
    "int First() { return 42; }", "void Second() {}", "#endregion", "void Excluded() {}", "}",
].join("\n");

const expected = {
    TEXT: [
        filename, "ClassDeclaration Demo", "  Region Pick <b>&\"'𠮷�",
        "    MethodDeclaration First (First()) : int", "    MethodDeclaration Second (Second()) : void", "",
    ].join("\n"),
    XML: [
        '<?xml version="1.0" encoding="UTF-8"?>', '<structure version="1" file="Output&amp;𠮷.cs">',
        '  <node kind="ClassDeclaration" name="Demo">',
        '    <node kind="Region" name="Pick &lt;b&gt;&amp;&quot;&apos;𠮷�">',
        '      <node kind="MethodDeclaration" name="First" signature="First()" type="int" />',
        '      <node kind="MethodDeclaration" name="Second" signature="Second()" type="void" />',
        "    </node>", "  </node>", "</structure>", "",
    ].join("\n"),
    HTML: [
        "<!doctype html>", '<html lang="en">', "<head>", '  <meta charset="utf-8">',
        "  <title>Output&amp;𠮷.cs</title>",
        "  <style>body { font-family: system-ui, sans-serif; } li { white-space: pre-wrap; }</style>",
        "</head>", "<body>", "  <h1>Output&amp;𠮷.cs</h1>", "  <ul>", "    <li>ClassDeclaration Demo", "      <ul>",
        "        <li>Region Pick &lt;b&gt;&amp;\"'𠮷�", "          <ul>",
        "            <li>MethodDeclaration First (First()) : int</li>",
        "            <li>MethodDeclaration Second (Second()) : void</li>",
        "          </ul>", "        </li>", "      </ul>", "    </li>", "  </ul>", "</body>", "</html>", "",
    ].join("\n"),
} as const;
const extensions = { TEXT: "txt", XML: "xml", HTML: "html" } as const;
const expectedXaml = "Private.xaml\nElement Panel\n  Element Text\n";

/** Drives real Quick Picks and the VS Code simple save dialog from the existing CDP suite. */
export async function verifyExport(page: Page, frame: Frame, root: string,
    replay: (message: ViewMessage) => void, messages: readonly ViewMessage[]): Promise<void> {
    const clipboardMode = process.env.CSHARP_FILE_STRUCTURE_TEST_CLIPBOARD;
    const isolateClipboard = clipboardMode === "private-x11";
    const authority = process.env.XAUTHORITY;
    assert.ok(clipboardMode === "disabled" || (isolateClipboard && process.platform === "linux"
        && /^:\d+$/.test(process.env.DISPLAY ?? "") && authority
        && !process.env.WAYLAND_DISPLAY), "Clipboard isolation unavailable: expected a launcher-managed Xvfb display.");
    if (isolateClipboard) {
        assert.ok(authority && (await fs.stat(authority)).isFile()
            && ((await fs.stat(dirname(authority))).mode & 0o077) === 0,
        "Clipboard isolation unavailable: expected private X11 authorization.");
    }
    // The publisher resolves the directory before linking. The launcher root can be a Windows 8.3 alias.
    const folder = await fs.realpath(await fs.mkdtemp(join(root, "export-")));
    const sourcePath = join(folder, filename);
    await fs.writeFile(sourcePath, source, "utf8");
    const sourceDocument = await vscode.workspace.openTextDocument(vscode.Uri.file(sourcePath));
    const sourceEditor = await vscode.window.showTextDocument(sourceDocument);
    const sourceVersion = sourceDocument.version;
    const configuration = vscode.workspace.getConfiguration("files");
    const settingTarget = vscode.ConfigurationTarget.Global;
    const button = frame.getByRole("button", { name: "Export…" });
    const search = frame.locator("#search");
    const quickInput = page.locator(".quick-input-widget input:visible");
    const toast = page.locator(".notification-toast");
    page.setDefaultTimeout(10_000);
    const evidence = join(root, "export-checks.txt");

    async function ready(): Promise<void> {
        await frame.locator('#export[aria-disabled="false"]').waitFor();
    }

    async function pick(text: string): Promise<void> {
        await page.locator(".quick-input-widget .quick-input-list").getByText(text, { exact: true }).click();
    }

    async function begin(operation: "Save" | "Copy", format: keyof typeof expected, name = filename): Promise<void> {
        assert.ok(operation === "Save" || isolateClipboard, "Clipboard test blocked outside a private display.");
        await ready();
        await button.press("Enter");
        await page.getByText("Export Method — " + name, { exact: true }).waitFor();
        await frame.locator('#export[aria-disabled="true"]').waitFor();
        await pick(operation);
        await page.getByText("Export Format — " + name, { exact: true }).waitFor();
        await pick(format);
        if (operation === "Save") {
            const defaultName = name + ".structure." + extensions[format];
            await page.waitForFunction(value => Array.from(document.querySelectorAll<HTMLInputElement>(".quick-input-widget input"))
                .some(input => input.value.endsWith(value)), defaultName, { timeout: 10_000 });
        }
    }

    async function status(text: string): Promise<void> {
        await toast.getByText(text, { exact: true }).waitFor();
        await ready();
        await vscode.commands.executeCommand("notifications.clearAll");
    }

    async function verifyCopy(format: keyof typeof expected, content: string, name = filename): Promise<void> {
        if (isolateClipboard) {
            await begin("Copy", format, name);
            await status("Structure copied to the clipboard.");
            assert.equal(await vscode.env.clipboard.readText(), content);
        }
    }

    async function savePath(path: string, replace = false): Promise<void> {
        await quickInput.fill(path);
        await quickInput.press("Enter");
        if (replace) {
            await page.getByText(basename(path) + " already exists. Are you sure you want to overwrite it?", { exact: true }).waitFor();
            await quickInput.press("Enter");
        }
    }

    try {
        await configuration.update("readonlyInclude", { "**/Output*.cs": true }, settingTarget);
        await frame.getByRole("treeitem", { name: "Class Demo", exact: true }).waitFor();
        await search.fill("no matching entry");
        await frame.locator('#export[title$="No structure to export."]').waitFor();
        await search.fill("Pick");
        const first = frame.getByRole("treeitem", { name: "Method First() int", exact: true });
        await ready();
        await frame.getByRole("button", { name: "Expand All" }).click();
        await first.click();
        await frame.locator('#wrapRegion[title*="read-only"]').waitFor();
        await frame.getByRole("button", { name: "Collapse All" }).click();
        await first.waitFor({ state: "hidden" });

        for (const [format, extension] of Object.entries(extensions) as [keyof typeof expected, string][]) {
            await begin("Save", format);
            const path = join(folder, filename + ".structure." + extension);
            await quickInput.press("Enter");
            await status("Structure saved.");
            assert.deepEqual(await fs.readFile(path), Buffer.from(expected[format], "utf8"));

            await frame.getByRole("button", { name: "Expand All" }).click();
            await first.click();
            await verifyCopy(format, expected[format]);
            await frame.getByRole("button", { name: "Collapse All" }).click();
        }

        const parsed = await frame.locator("body").evaluate((_body, data) => {
            const xml = new DOMParser().parseFromString(data.XML, "application/xml");
            const html = new DOMParser().parseFromString(data.HTML, "text/html");
            return {
                xmlError: xml.querySelector("parsererror")?.textContent,
                xmlName: xml.querySelector("structure > node > node")?.getAttribute("name"),
                htmlName: html.querySelector("li > ul > li")?.firstChild?.textContent?.trim(),
                extraElements: html.querySelectorAll("script, link, a, b").length,
            };
        }, expected);
        assert.deepEqual(parsed, {
            xmlError: undefined, xmlName: "Pick <b>&\"'𠮷�", htmlName: "Region Pick <b>&\"'𠮷�", extraElements: 0,
        });
        await fs.appendFile(evidence, "G3-E AC1/AC2: exact saved bytes for all formats; filtered, collapsed, selected, read-only; XML/HTML parsed.\n"
            + (isolateClipboard ? "G3-E AC1: real clipboard matches TEXT, XML and HTML on a private Xvfb display.\n"
                : "G3-E clipboard: NOT VERIFIED (partial regression mode; no clipboard operations).\n"));

        await begin("Save", "TEXT");
        await quickInput.press("Escape");
        await status("Export canceled.");
        assert.equal(await button.evaluate(node => document.activeElement === node), true);

        const occupied = join(folder, "occupied.txt");
        await fs.writeFile(occupied, "keep existing");
        await begin("Save", "TEXT");
        await savePath(occupied, true);
        await status("The destination already exists. Choose a different file name.");
        assert.equal(await fs.readFile(occupied, "utf8"), "keep existing");

        const alias = join(folder, "alias.txt");
        await fs.link(sourcePath, alias);
        await begin("Save", "TEXT");
        await savePath(alias, true);
        await status("Cannot save over the source document. Choose a different file name.");
        assert.equal(await fs.readFile(alias, "utf8"), source);

        const stale = join(folder, "stale.txt");
        await begin("Save", "TEXT");
        await quickInput.waitFor();
        const request = messages.filter(message => message.type === "export").at(-1);
        assert.ok(request);
        replay({ ...request, type: "filter", query: "Second" });
        replay({ ...request, type: "filter", query: "Pick" });
        await savePath(stale);
        await status("The document or search changed. Export the current results again.");
        await assert.rejects(fs.stat(stale), { code: "ENOENT" });

        const originalFs = require("node:fs/promises") as typeof fs;
        const originalLink = originalFs.link;
        const originalOpen = originalFs.open;
        const node = process.env.CSHARP_FILE_STRUCTURE_TEST_NODE;
        assert.ok(node);
        const race = join(folder, "race.txt");
        const unsupported = join(folder, "unsupported.txt");
        const unwritable = join(folder, "unwritable.txt");
        const staleDuringWrite = join(folder, "stale-during-write.txt");
        let failWrite = false;
        let changeFilterAfterWrite = false;
        let competitorCreated = false;
        originalFs.link = async (from, to) => {
            if (!relative(race, String(to))) {
                await runProcess(node, ["-e", 'require("node:fs").writeFileSync(process.argv[1], "competing file", { flag: "wx" })', race]);
                competitorCreated = true;
            }
            if (!relative(unsupported, String(to))) {
                throw Object.assign(new Error("simulated unsupported hard link"), { code: "ENOTSUP" });
            }
            await originalLink(from, to);
        };
        originalFs.open = async (...args) => {
            const handle = await originalOpen(...args);
            if (args[1] === "wx" && String(args[0]).includes(".cfs-export-")) {
                if (failWrite) {
                    handle.writeFile = async () => { throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" }); };
                } else if (changeFilterAfterWrite) {
                    const writeFile = handle.writeFile.bind(handle);
                    handle.writeFile = async (data, options) => {
                        await writeFile(data, options);
                        replay({ ...request, type: "filter", query: "Second" });
                        replay({ ...request, type: "filter", query: "Pick" });
                    };
                }
            }
            return handle;
        };
        try {
            await begin("Save", "TEXT");
            await savePath(race);
            await status("A file with the same name was created while saving. Choose a different file name.");
            assert.equal(competitorCreated, true, "The independent competitor must create the canonical destination before link");
            assert.equal(await fs.readFile(race, "utf8"), "competing file");
            changeFilterAfterWrite = true;
            await begin("Save", "TEXT");
            await savePath(staleDuringWrite);
            await status("The document or search changed. Export the current results again.");
            await assert.rejects(fs.stat(staleDuringWrite), { code: "ENOENT" });
            changeFilterAfterWrite = false;
            await begin("Save", "TEXT");
            await savePath(unsupported);
            await status("The destination file system does not support hard links. You can still copy the structure.");
            await assert.rejects(fs.stat(unsupported), { code: "ENOENT" });
            failWrite = true;
            await begin("Save", "TEXT");
            await savePath(unwritable);
            await status("Could not save the structure. Check the destination and write permissions.");
            await assert.rejects(fs.stat(unwritable), { code: "ENOENT" });
            await verifyCopy("TEXT", expected.TEXT);
        } finally {
            originalFs.link = originalLink;
            originalFs.open = originalOpen;
        }

        assert.deepEqual((await fs.readdir(folder)).sort(), [
            filename, ...Object.values(extensions).map(extension => filename + ".structure." + extension),
            "alias.txt", "occupied.txt", "race.txt",
        ].sort());
        assert.equal(await fs.readFile(sourcePath, "utf8"), source);
        assert.equal(sourceEditor.document.getText(), source);
        assert.equal(sourceEditor.document.version, sourceVersion);

        const xamlName = "Private.xaml";
        const xamlSource = '<Panel xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"><Text x:Name="attribute-secret">body-secret</Text><Icon /></Panel>';
        const xamlPath = join(folder, xamlName);
        await fs.writeFile(xamlPath, xamlSource);
        const xamlEditor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(xamlPath)));
        await frame.getByRole("treeitem", { name: "Element Text attribute-secret", exact: true }).waitFor();
        await search.fill("attribute-secret");
        await begin("Save", "TEXT", xamlName);
        await quickInput.press("Enter");
        await status("Structure saved.");
        assert.equal(await fs.readFile(join(folder, xamlName + ".structure.txt"), "utf8"), expectedXaml);
        await verifyCopy("TEXT", expectedXaml, xamlName);

        const staleVersion = join(folder, "stale-version.txt");
        await begin("Save", "TEXT", xamlName);
        await quickInput.waitFor();
        assert.equal(await xamlEditor.edit(builder => builder.insert(new vscode.Position(0, 0), "<!--changed-->")), true);
        await savePath(staleVersion);
        await status("The document or search changed. Export the current results again.");
        await assert.rejects(fs.stat(staleVersion), { code: "ENOENT" });
        assert.equal(await fs.readFile(xamlPath, "utf8"), xamlSource);
        await vscode.commands.executeCommand("workbench.action.files.revert");
        await fs.appendFile(evidence, "G3-E AC2: XAML attribute search kept the element without the attribute or body.\n"
            + "G3-E AC3: cancel, stale version and filter (dialog and before link), existing/alias, process race, link/write failures and cleanup.\n"
            + (isolateClipboard ? "G3-E AC3: real clipboard copy remains available after save failure.\n" : ""));
    } finally {
        await configuration.update("readonlyInclude", undefined, settingTarget);
    }
}
