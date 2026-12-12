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
    iconForeground: "既定の種類アイコン",
    fieldIconForeground: "フィールドと定数のアイコン",
    propertyIconForeground: "プロパティとインデクサーのアイコン",
    methodIconForeground: "メソッドのアイコン",
    nameForeground: "名前とシグネチャ",
    typeForeground: "戻り値と型",
    regionForeground: "リージョン名",
    regionBorder: "リージョンの枠線",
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
<html lang="ja">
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
            <div id="toolbar" role="toolbar" aria-label="構造の操作">
                <div class="tool-group">
                    ${tool("expandAll", "全展開", "expand-all")}
                    ${tool("collapseAll", "全折りたたみ", "collapse-all")}
                </div>
                <div class="tool-group">
                    ${tool("previousItem", "前のアイテムへ移動", "chevron-up")}
                    ${tool("nextItem", "次のアイテムへ移動", "chevron-down")}
                </div>
                <div class="tool-group">
                    ${tool("wrapRegion", "Regionで囲む", "group-by-ref-type")}
                    ${tool("unwrapRegion", "Region解除", "ungroup-by-ref-type")}
                </div>
                <div class="tool-group">
                    <button id="autoNavigate" type="button" aria-label="自動移動" aria-pressed="true" title="自動移動 ON" tabindex="-1">
                        <span id="autoNavigate-icon" class="codicon codicon-go-to-file" aria-hidden="true"></span>
                    </button>
                    ${tool("export", "出力…", "share")}
                    <button id="openColors" type="button" aria-label="配色設定" aria-haspopup="dialog" title="配色設定" tabindex="-1">
                        <span class="codicon codicon-symbol-color" aria-hidden="true"></span>
                    </button>
                </div>
            </div>
            <div id="toolbar-reason" hidden></div>
        </div>
        <div class="search">
            <label for="search" class="sr-only">構造を検索</label>
            <input id="search" type="text" placeholder="構造を検索" spellcheck="false" autocomplete="off" disabled>
            <button id="clear" type="button" title="検索をクリア" aria-label="検索をクリア" disabled>
                <span class="codicon codicon-close" aria-hidden="true"></span>
            </button>
        </div>
        <div id="search-notice" hidden>検索中はソースを編集できません</div>
        <div id="status" role="status" aria-atomic="true">
            <div id="document-status" hidden><span id="status-icon" aria-hidden="true" hidden></span><span id="message"></span></div>
            <div id="edit-status" hidden></div>
            <div id="match-count" hidden></div>
        </div>
        <button id="retry" type="button" hidden>再解析</button>
    </header>
    <main id="tree-scroll" aria-label="ファイルの構造">
        <div id="tree" role="tree" aria-label="構造" aria-multiselectable="true" hidden></div>
    </main>
    <dialog id="color-dialog" aria-labelledby="color-title">
        <div class="color-dialog-header">
            <h2 id="color-title">配色設定</h2>
            <form method="dialog">
                <button type="submit" aria-label="閉じる" title="閉じる">
                    <span class="codicon codicon-close" aria-hidden="true"></span>
                </button>
            </form>
        </div>
        <label for="color-name">対象</label>
        <select id="color-name" autofocus>
            ${Object.entries(viewColorLabels).map(([name, label]) => `<option value="${name}">${label}</option>`).join("")}
        </select>
        <div class="color-dialog-value">
            <label for="color-value">色</label>
            <input id="color-value" type="color">
            <button id="resetColor" type="button">テーマ色に戻す</button>
        </div>
    </dialog>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>
`;
}
