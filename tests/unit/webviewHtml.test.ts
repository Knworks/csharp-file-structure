import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderWebviewHtml } from "../../src/views/webviewHtml";

describe("renderWebviewHtml", () => {
    const html = renderWebviewHtml({
        cspSource: "https://webview.example",
        nonce: "abc123",
        scriptUri: "https://webview.example/main.js",
        stylesUri: "https://webview.example/styles.css",
        iconsUri: "https://webview.example/codicon.css",
    });

    it("declares English and renders English interface text", () => {
        assert.match(html, /<html lang="en">/);
        assert.match(html, /aria-label="Color Settings"/);
        assert.doesNotMatch(html, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u);
    });

    it("restricts scripts to the nonce and denies other sources by default", () => {
        assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src https:\/\/webview\.example; font-src https:\/\/webview\.example; script-src 'nonce-abc123'"/);
    });

    it("loads only the bundled entry point as a nonce-authorized module", () => {
        const scripts = html.match(/<script\b[^>]*>/g) ?? [];
        assert.deepEqual(scripts, ['<script type="module" nonce="abc123" src="https://webview.example/main.js">']);
    });
});
