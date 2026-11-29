export interface WebviewHtmlOptions {
    /** Origin that VS Code allows for bundled webview resources. */
    readonly cspSource: string;
    /** Per-render random value that authorizes the module script. */
    readonly nonce: string;
    /** Webview-safe URI of the bundled ES module entry point. */
    readonly scriptUri: string;
}

/** Renders the webview document; only the nonce-authorized bundled script may run. */
export function renderWebviewHtml(options: WebviewHtmlOptions): string {
    const { cspSource, nonce, scriptUri } = options;
    const csp = [
        "default-src 'none'",
        `style-src ${cspSource}`,
        `script-src 'nonce-${nonce}'`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>C# File Structure</title>
</head>
<body>
    <p id="status"></p>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>
`;
}
