import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import yauzl from "yauzl";
import { getTarget } from "./vsix-targets.mjs";

const analyzer = "extension/bin/analyzer/";
const maxBytes = 50 * 1024 ** 2;

function machine(buffer, format) {
    if (format === "PE") {
        assert.equal(buffer.readUInt16LE(0), 0x5a4d);
        const offset = buffer.readUInt32LE(0x3c);
        assert.equal(buffer.readUInt32LE(offset), 0x4550);
        return buffer.readUInt16LE(offset + 4);
    }
    if (format === "ELF") {
        assert.equal(buffer.readUInt32LE(0), 0x464c457f);
        assert.equal(buffer[4], 2, "ELF64");
        assert.equal(buffer[5], 1, "little-endian ELF");
        return buffer.readUInt16LE(18);
    }
    assert.equal(buffer.readUInt32LE(0), 0xfeedfacf, "64-bit Mach-O");
    return buffer.readUInt32LE(4);
}

/** Checks package identity, bundled dependencies, native file architecture and size. */
export async function verifyVsix(name, path) {
    const target = getTarget(name);
    const bytes = statSync(path).size;
    assert.ok(bytes <= maxBytes, `VSIX has ${bytes} bytes (limit ${maxBytes})`);
    const zip = await yauzl.openPromise(path, { autoClose: false, strictFileNames: true });
    try {
        const files = new Map();
        for await (const entry of zip.eachEntry()) {
            assert.ok(!files.has(entry.fileName), `Duplicate member: ${entry.fileName}`);
            files.set(entry.fileName, entry);
        }
        function requireEntry(name) {
            const entry = files.get(name);
            assert.ok(entry?.uncompressedSize > 0, `Missing or empty VSIX entry: ${name}`);
            return entry;
        }
        async function read(name, limit = 1024 * 1024) {
            const entry = requireEntry(name);
            assert.ok(entry.uncompressedSize <= limit, `Unexpected size: ${name}`);
            return Buffer.concat(await Array.fromAsync(await zip.openReadStreamPromise(entry)));
        }
        const vsixManifest = (await read("extension.vsixmanifest")).toString();
        const identity = vsixManifest.match(/<Identity\b[^>]*>/)?.[0];
        assert.ok(identity);
        for (const [key, value] of Object.entries({ Id: "csharp-file-structure", Publisher: "knworks", TargetPlatform: name })) {
            assert.ok(identity.includes(` ${key}="${value}"`), `Unexpected VSIX ${key}`);
        }
        const manifest = JSON.parse(await read("extension/package.json"));
        assert.equal(`${manifest.publisher}.${manifest.name}`, "knworks.csharp-file-structure");
        assert.equal(manifest.engines.vscode, "^1.148.0");
        assert.ok(identity.includes(` Version="${manifest.version}"`), "VSIX version mismatch");
        assert.equal(manifest.main, "./dist/host/extension.js");
        assert.equal(manifest.icon, "resources/marketplace-icon.png");
        assert.ok(vsixManifest.includes('Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/resources/marketplace-icon.png"'),
            "VSIX does not advertise its Marketplace icon");
        const icon = await read(`extension/${manifest.icon}`);
        assert.equal(icon.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "Marketplace icon must be a PNG");
        assert.equal(icon.readUInt32BE(16), 256, "Marketplace icon width");
        assert.equal(icon.readUInt32BE(20), 256, "Marketplace icon height");
        const changelog = (await read("extension/changelog.md")).toString().split(/\r?\n/);
        assert.ok(changelog.includes(`## ${manifest.version}`), "Changelog does not contain the VSIX version");
        const deps = JSON.parse(await read(`${analyzer}StructureAnalyzer.deps.json`));
        assert.ok(deps.runtimeTarget.name.endsWith(`/${target.rid}`), "Runtime identifier mismatch");
        const config = JSON.parse(await read(`${analyzer}StructureAnalyzer.runtimeconfig.json`));
        assert.ok(config.runtimeOptions.includedFrameworks.some(framework => framework.name === "Microsoft.NETCore.App"));
        for (const file of ["LICENSE.txt", "readme.md", "resources/activitybar.svg", "dist/host/extension.js",
            "dist/webview/main.js", "dist/webview/styles.css", "dist/webview/codicon.ttf",
            "dist/webview/codicon-LICENSE.txt", "dist/webview/codicon-LICENSE-CODE.txt",
            "licenses/dotnet-LICENSE.txt", "licenses/dotnet-THIRD-PARTY-NOTICES.txt", "licenses/roslyn-LICENSE.txt",
            "licenses/Microsoft.CodeAnalysis.Common-THIRD-PARTY-NOTICES.rtf",
            "licenses/Microsoft.CodeAnalysis.CSharp-THIRD-PARTY-NOTICES.rtf",
            "bin/analyzer/Microsoft.CodeAnalysis.CSharp.dll", "bin/analyzer/Microsoft.CodeAnalysis.dll",
            "bin/analyzer/StructureAnalyzer.dll", "bin/analyzer/System.Private.CoreLib.dll"]) {
            requireEntry(`extension/${file}`);
        }
        for (const file of files.keys()) {
            assert.ok(/^(?:\[Content_Types\]\.xml|extension\.vsixmanifest|extension\/(?:LICENSE\.txt|readme\.md|changelog\.md|package\.json|resources\/(?:activitybar\.svg|marketplace-icon\.png)|dist\/(?:host|webview)\/.*|bin\/analyzer\/.*|licenses\/.*))$/.test(file),
                `Unexpected VSIX entry: ${file}`);
        }
        for (const file of [target.appHost, target.runtime]) {
            const buffer = await read(`${analyzer}${file}`, 20 * 1024 ** 2);
            assert.equal(machine(buffer, target.format), target.machine, `Machine mismatch: ${file}`);
        }
        const unixMode = (requireEntry(analyzer + target.appHost).externalFileAttributes >>> 16) & 0o777;
        if (target.format !== "PE") {
            assert.ok(unixMode & 0o100, "Apphost lacks Unix owner execute permission");
        }
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) {
            hash.update(chunk);
        }
        return { target: name, rid: target.rid, format: target.format, machine: target.machine,
            version: manifest.version, bytes, unixMode: unixMode.toString(8), sha256: hash.digest("hex"), status: "pass" };
    } finally {
        zip.close();
    }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
    const [target, path] = process.argv.slice(2);
    console.log(JSON.stringify(await verifyVsix(target, path), null, 2));
}
