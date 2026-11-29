/**
 * Quotes a path for `@vscode/test-electron` 2.5.2, which on Windows starts VS Code with
 * `shell: true` and joins its arguments without escaping. Other platforms spawn without a shell.
 */
export function quotePathForLaunch(path: string, platform: NodeJS.Platform = process.platform): string {
    if (platform !== "win32") {
        return path;
    }
    if (path.includes('"')) {
        throw new Error(`Cannot pass a path containing a double quote to VS Code: ${path}`);
    }
    return `"${path}"`;
}
