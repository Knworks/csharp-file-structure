import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const output = new URL("../dist/webview/", import.meta.url);
const codicons = new URL("../node_modules/@vscode/codicons/", import.meta.url);
const assets = [
    [new URL("../webview/styles.css", import.meta.url), "styles.css"],
    [new URL("dist/codicon.css", codicons), "codicon.css"],
    [new URL("dist/codicon.ttf", codicons), "codicon.ttf"],
    [new URL("LICENSE", codicons), "codicon-LICENSE.txt"],
    [new URL("LICENSE-CODE", codicons), "codicon-LICENSE-CODE.txt"],
];

for (const [source, destination] of assets) {
    copyFileSync(fileURLToPath(source), fileURLToPath(new URL(destination, output)));
}
