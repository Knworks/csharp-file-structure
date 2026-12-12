import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import type { Frame } from "playwright-core";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../src/extension";
import { extensionId, showStructureCommandId } from "../../src/identifiers";
import { analyzerExecutable } from "../../src/services/analyzerClient";
import { fixture, measureAnalyzer, peakWorkingSet, sample } from "./analyzer";

/** Runs G5 in the isolated Release test profile and saves samples before enforcing limits. */
export async function run(): Promise<void> {
    const root = process.env.CSHARP_FILE_STRUCTURE_EXPECTED_ROOT;
    const profile = process.env.CSHARP_FILE_STRUCTURE_PROFILE_ROOT;
    const portFile = process.env.CSHARP_FILE_STRUCTURE_CDP_PORT_FILE;
    const marker = process.env.CSHARP_FILE_STRUCTURE_RESULT_FILE;
    assert.ok(root && profile && portFile && marker);
    assert.equal(vscode.version, "1.148.0");
    const extension = vscode.extensions.getExtension<ExtensionApi>(extensionId);
    assert.ok(extension);
    assert.equal(extension.extensionPath.toLowerCase(), root.toLowerCase());
    const executable = analyzerExecutable(root);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${await readFile(portFile, "utf8")}`);
    const ui = [];
    let uiPeak: number;
    try {
        const api = await extension.activate();
        await vscode.commands.executeCommand(showStructureCommandId);
        const frame = await findFrame(browser);
        const search = frame.getByRole("textbox", { name: "Search structure" });
        for (const language of ["csharp", "xml", "xaml"] as const) {
            const text = fixture(language);
            const filename = `Performance.${language === "csharp" ? "cs" : language}`;
            const path = join(profile, "workspace", filename);
            await writeFile(path, text);
            const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path));
            const source = editor.document;
            const original = language === "xml" ? "item" : "M0";
            const offset = source.getText().indexOf(original);
            assert.ok(offset >= 0);
            await frame.waitForFunction(name => document.querySelector("#filename-text")?.textContent === name
                && document.querySelector("#tree")?.getAttribute("aria-disabled") === "false"
                && document.querySelectorAll("[role=treeitem]").length === 5_001, filename);
            let previous = original;
            const following = await sample(async index => {
                const next = `UpdatedNode${index}`;
                await armRenderProbe(frame, next, 5_001, false);
                const start = performance.timeOrigin + performance.now();
                assert.equal(await editor.edit(edit => edit.replace(new vscode.Range(
                    source.positionAt(offset), source.positionAt(offset + previous.length),
                ), next)), true);
                previous = next;
                try {
                    return (await renderTimestamp(frame)).render - start;
                } catch (error) {
                    const state = api.documentAnalysis.state;
                    const details = state.kind === "result"
                        ? { status: state.result.status, firstChild: state.result.roots[0]?.children[0]?.name,
                            version: state.result.version } : { state: state.kind };
                    throw new Error(`G5 following ${language}, editor version ${source.version}, analyzer ${JSON.stringify(details)}`,
                        { cause: error });
                }
            });
            const filtering = await sample(async () => {
                await search.fill("");
                await frame.waitForFunction(() => document.querySelectorAll("[role=treeitem]").length === 5_001);
                await armRenderProbe(frame, previous, 2, true);
                await search.fill(previous);
                const { start, render } = await renderTimestamp(frame);
                return render - start;
            });
            await search.fill("");
            ui.push({ language, nodes: 5_001, following, filtering });
        }
        // The runtime's peak is monotonic over the entire persistent UI analyzer session.
        const processes = await import("node:child_process");
        const powershell = join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe");
        const children = processes.execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
            `(Get-CimInstance Win32_Process -Filter 'ParentProcessId = ${process.pid}') | Where-Object Name -eq 'StructureAnalyzer.exe' | Select-Object -ExpandProperty ProcessId`],
        { encoding: "utf8", windowsHide: true, timeout: 10_000 }).trim().split(/\s+/).map(Number);
        assert.ok(children.length === 1 && children[0]! > 0, "Expected the Extension Host's product analyzer");
        uiPeak = peakWorkingSet(children[0]!);
    } finally {
        await browser.close();
    }
    const analyzer = await measureAnalyzer(executable);
    const peakBytes = Math.max(uiPeak, analyzer.peakBytes);
    const limits = { coldMs: 1_500, warmMs: 500, followingMs: 1_000, searchMs: 300, peakBytes: 256 * 1024 ** 2 };
    const checks = [
        { scenario: "cold", actual: analyzer.cold.p95Ms, limit: limits.coldMs },
        ...analyzer.warm.map(run => ({ scenario: `warm ${run.language}`, actual: run.p95Ms, limit: limits.warmMs })),
        ...ui.flatMap(run => [
            { scenario: `following ${run.language}`, actual: run.following.p95Ms, limit: limits.followingMs },
            { scenario: `search ${run.language}`, actual: run.filtering.p95Ms, limit: limits.searchMs },
        ]),
        { scenario: "PeakWorkingSet64", actual: peakBytes, limit: limits.peakBytes },
    ];
    const failed = checks.filter(({ actual, limit }) => !Number.isFinite(actual) || actual < 0 || actual > limit);
    const result = {
        sha: process.env.CSHARP_FILE_STRUCTURE_SHA, runner: process.env.RUNNER_OS, image: process.env.ImageOS,
        os: process.platform, release: release(), cpu: process.arch, vscode: vscode.version,
        dotnetSdk: process.env.CSHARP_FILE_STRUCTURE_DOTNET_SDK,
        node: process.versions.node, command: "npm run test:performance", repetitions: 20, percentileRank: 19,
        analyzer, ui, peakBytes, checks, failed, status: failed.length ? "fail" : "pass",
    };
    const json = JSON.stringify(result, null, 2);
    await writeFile(join(profile, "performance.json"), json + "\n");
    console.log(JSON.stringify({ status: result.status, checks }));
    assert.deepEqual(failed, [], "G5 limits exceeded");
    await writeFile(marker, extension.extensionPath);
}

async function findFrame(browser: Awaited<ReturnType<typeof chromium.connectOverCDP>>): Promise<Frame> {
    const deadline = performance.now() + 15_000;
    do {
        for (const context of browser.contexts()) {
            for (const page of context.pages()) {
                for (const frame of page.frames()) {
                    if (await frame.locator("#tree").count().catch(() => 0)) {
                        return frame;
                    }
                }
            }
        }
        await delay(50);
    } while (performance.now() < deadline);
    throw new Error("G5 structure view was not rendered");
}

interface RenderProbe {
    readonly renderProbe?: Promise<{ start: number; render: number }>;
}

async function armRenderProbe(frame: Frame, label: string, count: number, measureSearch: boolean): Promise<void> {
    await frame.evaluate(({ label, count, measureSearch }) => {
        const tree = document.querySelector("#tree");
        const search = document.querySelector("#search");
        if (!tree || !search) {
            throw new Error("G5 UI controls are missing");
        }
        const probe = new Promise<{ start: number; render: number }>((resolve, reject) => {
            let start = 0;
            const onInput = () => { start = performance.timeOrigin + performance.now(); };
            if (measureSearch) {
                search.addEventListener("input", onInput, { capture: true, once: true });
            }
            const observer = new MutationObserver(() => {
                const rows = tree.querySelectorAll("[role=treeitem]");
                if (rows.length === count && tree.textContent?.includes(label)) {
                    observer.disconnect();
                    clearTimeout(timeout);
                    resolve({ start, render: performance.timeOrigin + performance.now() });
                }
            });
            observer.observe(tree, { childList: true, subtree: true, characterData: true });
            const timeout = setTimeout(() => {
                observer.disconnect();
                search.removeEventListener("input", onInput, true);
                reject(new Error(`G5 tree did not show ${label} with ${count} rows. Found ${tree.querySelectorAll("[role=treeitem]").length} rows and leading text ${tree.textContent?.slice(0, 250)}`));
            }, 10_000);
        });
        void probe.catch(() => {});
        Object.assign(window, { renderProbe: probe } satisfies RenderProbe);
    }, { label, count, measureSearch });
}

async function renderTimestamp(frame: Frame): Promise<{ start: number; render: number }> {
    return frame.evaluate(async () => {
        const probe = (window as Window & RenderProbe).renderProbe;
        if (!probe) {
            throw new Error("G5 render probe was not armed");
        }
        return probe;
    });
}
