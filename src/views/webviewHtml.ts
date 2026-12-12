export interface WebviewHtmlOptions {
    /** Origin that VS Code allows for bundled webview resources. */
    readonly cspSource: string;
    /** Per-render random value that authorizes the module script. */
    readonly nonce: string;
    /** Webview-safe URI of the bundled ES module entry point. */
    readonly scriptUri: string;
    readonly stylesUri: string;
    readonly iconsUri: string;
}

export const viewColorLabels = {
    iconForeground: "Default symbol icons",
    fieldIconForeground: "Field and constant icons",
    propertyIconForeground: "Property and indexer icons",
    methodIconForeground: "Method icons",
    nameForeground: "Names and signatures",
    typeForeground: "Return types and other types",
    regionForeground: "Region names",
    regionBorder: "Region borders",
} as const;

function tool(id: string, label: string, icon: string): string {
    return `<button id="${id}" type="button" aria-label="${label}" aria-describedby="${id}-reason" tabindex="-1">
        <span class="codicon codicon-${icon}" aria-hidden="true"></span>
    </button><span id="${id}-reason" class="sr-only"></span>`;
}

/** Renders the webview document; only the nonce-authorized bundled script may run. */
export function renderWebviewHtml(options: WebviewHtmlOptions): string {
    const { cspSource, nonce, scriptUri, stylesUri, iconsUri } = options;
    const csp = [
        "default-src 'none'",
        `style-src ${cspSource}`,
        `font-src ${cspSource}`,
        `script-src 'nonce-${nonce}'`,
    ].join("; ");

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>C# File Structure</title>
    <link rel="stylesheet" href="${iconsUri}">
    <link rel="stylesheet" href="${stylesUri}">
</head>
<body>
    <header>
        <h2 id="filename" class="filename" dir="rtl" hidden><bdi id="filename-text"></bdi></h2>
        <div class="toolbar-area">
            <div id="toolbar" role="toolbar" aria-label="Structure actions">
                <div class="tool-group">
                    ${tool("expandAll", "Expand All", "expand-all")}
                    ${tool("collapseAll", "Collapse All", "collapse-all")}
                </div>
                <div class="tool-group">
                    ${tool("previousItem", "Previous Item", "chevron-up")}
                    ${tool("nextItem", "Next Item", "chevron-down")}
                </div>
                <div class="tool-group">
                    ${tool("wrapRegion", "Wrap in Region", "group-by-ref-type")}
                    ${tool("unwrapRegion", "Unwrap Region", "ungroup-by-ref-type")}
                </div>
                <div class="tool-group">
                    <button id="autoNavigate" type="button" aria-label="Auto Navigate" aria-pressed="true" title="Auto Navigate: On" tabindex="-1">
                        <span id="autoNavigate-icon" class="codicon codicon-go-to-file" aria-hidden="true"></span>
                    </button>
                    ${tool("export", "Export…", "share")}
                    <button id="openColors" type="button" aria-label="Color Settings" aria-haspopup="dialog" title="Color Settings" tabindex="-1">
                        <span class="codicon codicon-symbol-color" aria-hidden="true"></span>
                    </button>
                </div>
            </div>
            <div id="toolbar-reason" hidden></div>
        </div>
        <div class="search">
            <label for="search" class="sr-only">Search structure</label>
            <input id="search" type="text" placeholder="Search structure" spellcheck="false" autocomplete="off" disabled>
            <button id="clear" type="button" title="Clear Search" aria-label="Clear Search" disabled>
                <span class="codicon codicon-close" aria-hidden="true"></span>
            </button>
        </div>
        <div id="search-notice" hidden>Source editing is unavailable while searching.</div>
        <div id="status" role="status" aria-atomic="true">
            <div id="document-status" hidden><span id="status-icon" aria-hidden="true" hidden></span><span id="message"></span></div>
            <div id="edit-status" hidden></div>
            <div id="match-count" hidden></div>
        </div>
        <button id="retry" type="button" hidden>Retry Analysis</button>
    </header>
    <main id="tree-scroll" aria-label="File structure">
        <div id="tree" role="tree" aria-label="Structure" aria-multiselectable="true" hidden></div>
    </main>
    <dialog id="color-dialog" aria-labelledby="color-title">
        <div class="color-dialog-header">
            <h2 id="color-title">Color Settings</h2>
            <form method="dialog">
                <button type="submit" aria-label="Close" title="Close">
                    <span class="codicon codicon-close" aria-hidden="true"></span>
                </button>
            </form>
        </div>
        <label for="color-name">Target</label>
        <select id="color-name" autofocus>
            ${Object.entries(viewColorLabels).map(([name, label]) => `<option value="${name}">${label}</option>`).join("")}
        </select>
        <div class="color-dialog-value">
            <label for="color-value">Color</label>
            <input id="color-value" type="color">
            <button id="resetColor" type="button">Reset to Theme Color</button>
        </div>
    </dialog>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>
`;
}
