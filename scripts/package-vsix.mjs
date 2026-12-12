import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyVsix } from "./verify-vsix.mjs";
import { getTarget } from "./vsix-targets.mjs";

const repository = fileURLToPath(new URL("../", import.meta.url));
const [flag, name, ...extra] = process.argv.slice(2);
if (flag !== "--target" || !name || extra.length) {
    throw new Error("Usage: npm run package -- --target <VSIX target>");
}
const target = getTarget(name);
if (process.platform === "win32" && target.format !== "PE") {
    throw new Error("Package Unix targets on Unix to preserve executable modes.");
}

function run(executable, args, cwd = repository) {
    const result = spawnSync(executable, args, { cwd, stdio: "inherit", windowsHide: true });
    if (result.status !== 0) {
        throw result.error ?? new Error(`${executable} exited with ${result.signal ?? result.status}`);
    }
}

function copyNotices(analyzerProject, destination) {
    const assets = JSON.parse(readFileSync(join(analyzerProject, "obj/project.assets.json"), "utf8"));
    const roots = Object.keys(assets.packageFolders);
    function copyNotice(packagePath, file, output) {
        const source = roots.map(root => join(root, packagePath, file)).find(existsSync);
        if (!source) {
            throw new Error(`Missing ${file} from ${packagePath}`);
        }
        copyFileSync(source, join(destination, output));
    }
    const pack = `microsoft.netcore.app.runtime.${target.rid}`;
    const dependencies = assets.project.frameworks["net10.0"].downloadDependencies;
    const runtime = dependencies.find(dependency => dependency.name.toLowerCase() === pack);
    const version = /^\[([\d.]+), \1\]$/.exec(runtime?.version)?.[1];
    if (!version) {
        throw new Error(`Could not resolve the exact version of ${pack}`);
    }
    copyNotice(`${pack}/${version}`, "LICENSE.TXT", "dotnet-LICENSE.txt");
    copyNotice(`${pack}/${version}`, "THIRD-PARTY-NOTICES.TXT", "dotnet-THIRD-PARTY-NOTICES.txt");
    for (const id of ["Microsoft.CodeAnalysis.Common", "Microsoft.CodeAnalysis.CSharp"]) {
        const key = Object.keys(assets.libraries).find(library => library.startsWith(`${id}/`));
        if (!key) {
            throw new Error(`Could not resolve ${id}`);
        }
        copyNotice(assets.libraries[key].path, "ThirdPartyNotices.rtf", `${id}-THIRD-PARTY-NOTICES.rtf`);
    }
    copyFileSync(join(repository, "resources/roslyn-LICENSE.txt"), join(destination, "roslyn-LICENSE.txt"));
}

const stage = mkdtempSync(join(tmpdir(), "csharp-file-structure-vsix-"));
try {
    const manifest = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
    const { name: extensionName, version } = manifest;
    const output = join(repository, `${extensionName}-${name}-${version}.vsix`);
    const stagedVsix = join(stage, "product.vsix");
    const extension = join(stage, "extension");
    const analyzer = join(extension, "bin/analyzer");
    const analyzerProject = join(repository, "analyzer/StructureAnalyzer");

    const tsc = join(repository, "node_modules/typescript/bin/tsc");
    run(process.execPath, [tsc, "--project", "tsconfig.host.json"]);
    run(process.execPath, [tsc, "--project", "tsconfig.webview.json"]);
    run(process.execPath, ["scripts/copy-webview-assets.mjs"]);
    mkdirSync(join(extension, "resources"), { recursive: true });
    for (const file of ["package.json", "README.md", "CHANGELOG.md", "resources/activitybar.svg", manifest.icon]) {
        copyFileSync(join(repository, file), join(extension, file));
    }
    copyFileSync(join(repository, "LICENSE"), join(extension, "LICENSE.txt"));
    for (const file of ["host", "webview"]) {
        cpSync(join(repository, "dist", file), join(extension, "dist", file), {
            recursive: true, filter: source => !source.endsWith(".js.map"),
        });
    }
    run("dotnet", ["publish", join(analyzerProject, "StructureAnalyzer.csproj"), "--configuration", "Release",
        "--runtime", target.rid, "--self-contained", "true", "-p:PublishSingleFile=false",
        "-p:DebugType=None", "-p:DebugSymbols=false", "-p:RestoreLockedMode=true", "-p:ProductPackage=true",
        "--output", analyzer]);
    const notices = join(extension, "licenses");
    mkdirSync(notices);
    copyNotices(analyzerProject, notices);
    run(process.execPath, [join(repository, "node_modules/@vscode/vsce/vsce"),
        "package", "--target", name, "--no-dependencies", "--out", stagedVsix], extension);
    console.log(JSON.stringify(await verifyVsix(name, stagedVsix), null, 2));
    copyFileSync(stagedVsix, output);
    console.log(output);
} finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
