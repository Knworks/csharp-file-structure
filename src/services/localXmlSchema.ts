import { open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, win32 } from "node:path";
import * as vscode from "vscode";

const maxBytes = 131_072;
const maxCharacters = 32_768;

export interface SchemaInput {
    readonly trusted: boolean;
    readonly setting: string;
    readonly location?: string;
    readonly text?: string;
}

/** Reads only a bounded, strictly decoded schema from within the trusted local workspace. */
export async function readLocalXmlSchema(uri: vscode.Uri): Promise<SchemaInput> {
    const trusted = vscode.workspace.isTrusted;
    const setting = vscode.workspace.getConfiguration("csharpFileStructure", uri).get<string>("xmlSchemaPath", "");
    const input = { trusted, setting };
    const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri;
    if (!trusted || uri.scheme !== "file" || uri.authority || folder?.scheme !== "file" || folder.authority
        || typeof setting !== "string" || extname(setting).toLowerCase() !== ".xsd"
        || isAbsolute(setting) || win32.isAbsolute(setting) || setting.includes(":")
        || setting.split(/[\\/]/u).includes("..")) {
        return input;
    }

    try {
        const root = await realpath(folder.fsPath);
        const location = await realpath(resolve(root, setting));
        const path = relative(root, location);
        if (!path || /^\.\.(?:$|[\\/])/u.test(path) || isAbsolute(path) || /^[/\\]{2}/u.test(location)) {
            return input;
        }
        const before = await stat(location, { bigint: true });
        if (!before.isFile() || before.size > BigInt(maxBytes)) {
            return input;
        }
        const file = await open(location, "r");
        try {
            const opened = await file.stat({ bigint: true });
            if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev
                || opened.size > BigInt(maxBytes) || await realpath(location) !== location) {
                return input;
            }
            const bytes = Buffer.alloc(Number(opened.size) + 1);
            let length = 0;
            while (length < bytes.length) {
                const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
                if (bytesRead === 0) {
                    break;
                }
                length += bytesRead;
            }
            const after = await file.stat({ bigint: true });
            if (length !== Number(opened.size) || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) {
                return input;
            }
            const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
            return text.length <= maxCharacters ? { ...input, location, text } : input;
        } finally {
            await file.close();
        }
    } catch {
        return input;
    }
}

export function sameSchema(left: SchemaInput | undefined, right: SchemaInput | undefined): boolean {
    return left?.trusted === right?.trusted && left?.setting === right?.setting
        && left?.location === right?.location && left?.text === right?.text;
}
