import type { FilteredNode } from "./structureTree";

export const exportExtensions = { TEXT: "txt", XML: "xml", HTML: "html" } as const;
export type ExportFormat = keyof typeof exportExtensions;

export interface StructureExport {
    readonly filename: string;
    readonly roots: readonly FilteredNode[];
}

/** Serializes only the fields shared by all export formats. */
export function serializeStructure({ filename, roots }: StructureExport, format: ExportFormat): string {
    const file = normalizeText(filename);
    const lines: string[] = [];

    function append(nodes: readonly FilteredNode[], depth: number): void {
        const indent = "  ".repeat(depth);
        for (const { node, children } of nodes) {
            const kind = normalizeText(node.kind);
            const name = normalizeText(node.name);
            const signature = node.signature && node.signature !== node.name ? normalizeText(node.signature) : "";
            const type = node.declaredType ? normalizeText(node.declaredType) : "";

            if (format === "XML") {
                const attributes = `${attribute("kind", kind)}${attribute("name", name)}`
                    + (signature ? attribute("signature", signature) : "") + (type ? attribute("type", type) : "");
                if (children.length) {
                    lines.push(`${indent}<node${attributes}>`);
                    append(children, depth + 1);
                    lines.push(`${indent}</node>`);
                } else {
                    lines.push(`${indent}<node${attributes} />`);
                }
            } else {
                const label = `${kind} ${name}${signature ? ` (${signature})` : ""}${type ? ` : ${type}` : ""}`;
                if (format === "TEXT") {
                    lines.push(`${indent}${label}`);
                    append(children, depth + 1);
                } else if (children.length) {
                    lines.push(`${indent}<li>${escapeText(label)}`, `${indent}  <ul>`);
                    append(children, depth + 2);
                    lines.push(`${indent}  </ul>`, `${indent}</li>`);
                } else {
                    lines.push(`${indent}<li>${escapeText(label)}</li>`);
                }
            }
        }
    }

    switch (format) {
        case "TEXT":
            lines.push(file);
            append(roots, 0);
            break;
        case "XML":
            lines.push('<?xml version="1.0" encoding="UTF-8"?>', `<structure version="1"${attribute("file", file)}>`);
            append(roots, 1);
            lines.push("</structure>");
            break;
        case "HTML":
            lines.push("<!doctype html>", '<html lang="ja">', "<head>", '  <meta charset="utf-8">',
                `  <title>${escapeText(file)}</title>`,
                "  <style>body { font-family: system-ui, sans-serif; } li { white-space: pre-wrap; }</style>",
                "</head>", "<body>", `  <h1>${escapeText(file)}</h1>`, "  <ul>");
            append(roots, 2);
            lines.push("  </ul>", "</body>", "</html>");
            break;
    }
    return `${lines.join("\n")}\n`;
}

function normalizeText(value: string): string {
    // Unicode mode keeps valid surrogate pairs intact while matching lone surrogates.
    return value.replace(/\r\n|[\r\n]/g, " ")
        .replace(/[^\u0009\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "\uFFFD");
}

function escapeText(value: string): string {
    return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function attribute(name: string, value: string): string {
    const escaped = escapeText(value).replaceAll('"', "&quot;").replaceAll("'", "&apos;").replaceAll("\t", "&#x9;");
    return ` ${name}="${escaped}"`;
}
