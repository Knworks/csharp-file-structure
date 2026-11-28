import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const executable = process.argv[2];
if (!executable) {
    throw new Error("Usage: node run-webview-probe.mjs <Code executable>");
}

const root = mkdtempSync(join(tmpdir(), "csharp-structure-webview-probe-"));
const fixture = join(root, "fixture");
const userData = join(root, "profile");
const marker = join(root, "message");
let app;
let closed;
let browser;
try {
    mkdirSync(fixture);
    mkdirSync(join(userData, "User"), { recursive: true });
    writeFileSync(join(userData, "User/settings.json"), JSON.stringify({
        "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoUpdate": false,
        "workbench.startupEditor": "none",
    }));
    writeFileSync(join(fixture, "package.json"), JSON.stringify({
        name: "webview-probe", publisher: "local", version: "0.0.1", engines: { vscode: "^1.148.0" },
        main: "./extension.js", activationEvents: ["onStartupFinished"],
    }));
    writeFileSync(join(fixture, "extension.js"), `
        const { writeFileSync } = require('node:fs');
        const vscode = require('vscode');
        exports.activate = () => {
            const panel = vscode.window.createWebviewPanel('probe', 'Readiness Probe',
                vscode.ViewColumn.One, { enableScripts: true });
            panel.webview.html = '<!doctype html><button type="button">Verify Webview</button>' +
                '<div role="status">Waiting</div><script nonce="probe">' +
                'const host = acquireVsCodeApi();' +
                'document.querySelector("button").addEventListener("click", () => host.postMessage({action:"verify"}));' +
                'window.addEventListener("message", (event) => { if (event.data === "ack") document.querySelector("[role=status]").textContent = "Confirmed"; });' +
                '</script>';
            panel.webview.onDidReceiveMessage(message => {
                if (message.action !== 'verify') return;
                writeFileSync(process.env.POC_WEBVIEW_MARKER, message.action);
                void panel.webview.postMessage('ack');
            });
        };
    `);

    app = spawn(resolve(executable), [
        "--user-data-dir", userData, "--extensions-dir", join(root, "extensions"),
        "--extensionDevelopmentPath=" + fixture, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
        "--skip-welcome", "--skip-release-notes", "--disable-workspace-trust", "--disable-gpu",
    ], {
        env: { ...process.env, POC_WEBVIEW_MARKER: marker },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
    });
    closed = once(app, "close").catch(() => []);
    let output = "";
    app.stderr.on("data", (chunk) => { output = (output + chunk).slice(-16000); });
    const port = await find(async () => {
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/.exec(output);
        if (app.exitCode !== null) {
            throw new Error("VS Code exited before the debugger opened");
        }
        return match?.[1];
    }, "loopback debugger");
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 10000 });
    const frame = await find(async () => {
        for (const context of browser.contexts()) {
            for (const page of context.pages()) {
                for (const candidate of page.frames()) {
                    if (await candidate.getByRole("button", { name: "Verify Webview" }).count().catch(() => 0) === 1) {
                        return candidate;
                    }
                }
            }
        }
    }, "Webview frame");
    await frame.getByRole("button", { name: "Verify Webview" }).press("Enter", { timeout: 5000 });
    await frame.getByText("Confirmed", { exact: true }).waitFor({ timeout: 5000 });
    assert.equal(readFileSync(marker, "utf8"), "verify");
    console.log("WEBVIEW PASS Playwright located the real Webview iframe, activated its button by keyboard, and observed the Host round trip");
} finally {
    await browser?.close().catch(() => undefined);
    if (app && app.exitCode === null) {
        app.kill();
    }
    await closed;
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function find(get, description) {
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
        const result = await get();
        if (result) {
            return result;
        }
        await delay(150);
    }
    throw new Error("Timed out waiting for " + description);
}
