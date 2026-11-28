import type { ExtensionContext } from "vscode";
import { AnalyzerClient } from "./client";

/** Exposes the single smoke check to the test host through the extension activation result. */
export function activate(context: ExtensionContext) {
    return {
        async smoke() {
            const executable = process.platform === "win32" ? "StructureAnalyzerPoc.exe" : "StructureAnalyzerPoc";
            const client = new AnalyzerClient(context.asAbsolutePath("analyzer/" + executable));
            try {
                const hello = await client.request("hello");
                const analysis = await client.request("analyze", {
                    uri: "untitled:PoC.cs",
                    version: 7,
                    language: "csharp",
                    text: "class 日本語 { void Sample() {} }",
                });
                await client.stop();
                return { hello, analysis };
            } finally {
                client.dispose();
            }
        },
    };
}
