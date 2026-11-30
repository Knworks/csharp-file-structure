import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { machine, release } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getTarget } from "./vsix-targets.mjs";

const [target, runner, ...extra] = process.argv.slice(2);
getTarget(target);
if (!runner || extra.length || !process.env.npm_execpath) {
    throw new Error("Usage: npm run verify:target -- <target> <runner>");
}
const repository = fileURLToPath(new URL("../", import.meta.url));
const evidence = resolve(repository, "out", "verification", target);
const environment = { ...process.env, CSHARP_FILE_STRUCTURE_TEST_EVIDENCE: evidence };
mkdirSync(evidence, { recursive: true });

function query(executable, args) {
    return execFileSync(executable, args, { cwd: repository, encoding: "utf8", windowsHide: true }).trim();
}

const lockPaths = ["package.json", "package-lock.json", "analyzer/StructureAnalyzer/packages.lock.json",
    "analyzer/StructureAnalyzer/packages.publish.lock.json"];
const sha = query("git", ["rev-parse", "HEAD"]);
const version = JSON.parse(query("git", ["show", "HEAD:package.json"])).version;
const artifactName = `csharp-file-structure-${target}-${version}.vsix`;
const vsix = join(repository, artifactName);
const report = {
    sha, target, runner, extensionVersion: version, vscode: "1.148.0", node: process.version,
    npm: query(process.execPath, [process.env.npm_execpath, "--version"]), dotnet: query("dotnet", ["--version"]),
    platform: process.platform, cpu: process.arch, machine: machine(), release: release(),
    image: { os: process.env.ImageOS, version: process.env.ImageVersion, runnerArch: process.env.RUNNER_ARCH },
    commands: {}, distribution: "not-verified",
};

function save() {
    writeFileSync(join(evidence, "result.json"), JSON.stringify(report, null, 2) + "\n");
}

function sameInputs() {
    return (!process.env.GITHUB_SHA || sha === process.env.GITHUB_SHA)
        && sha === query("git", ["rev-parse", "HEAD"])
        && query("git", ["status", "--porcelain=v1", "--", ...lockPaths]) === "";
}

async function run(key, executable, args) {
    console.log(`::group::${key}`);
    const chunks = [];
    const result = await new Promise(resolve => {
        const child = spawn(executable, args, { cwd: repository, env: environment, stdio: ["ignore", "pipe", "pipe"] });
        for (const stream of ["stdout", "stderr"]) {
            child[stream].on("data", chunk => {
                chunks.push(chunk);
                process[stream].write(chunk);
            });
        }
        child.once("error", error => resolve({ error: error.message, code: null }));
        child.once("close", (code, signal) => resolve({ code, signal }));
    });
    writeFileSync(join(evidence, `${key}.log`), Buffer.concat(chunks));
    report.commands[key] = { command: [executable, ...args], ...result, status: result.code === 0 ? "pass" : "fail" };
    save();
    console.log("::endgroup::");
    return result.code === 0;
}

function npm(key, args, xvfb = false) {
    const command = [process.execPath, process.env.npm_execpath, ...args];
    return xvfb ? run(key, "xvfb-run", ["-a", ...command]) : run(key, command[0], command.slice(1));
}

function notVerified(key, reason) {
    report.commands[key] = { status: "not-verified", reason };
}

try {
    if (!sameInputs() || query("git", ["status", "--porcelain=v1"]) !== ""
        || target !== `${process.platform}-${process.arch}` || /microsoft|wsl/i.test(release())
        || (process.env.RUNNER_ARCH && process.env.RUNNER_ARCH.toLowerCase() !== process.arch)) {
        throw new Error("Expected native OS/CPU and clean manifests and lockfiles matching the current SHA.");
    }
    if (report.node !== "v24.22.3" || report.npm !== "11.19.1" || report.dotnet !== "10.0.404") {
        throw new Error("Use the Node.js, npm and .NET SDK versions pinned by the repository.");
    }
    const restored = await npm("npm-ci", ["ci"]);
    if (!restored || !sameInputs()) {
        throw new Error("npm ci failed or the manifests and lockfiles changed.");
    }
    const build = await npm("build", ["run", "build"]);
    const unit = build && await npm("unit", ["test"]);
    const linux = process.platform === "linux";
    const integration = build && await npm("integration",
        linux ? ["run", "test:integration"] : ["run", "test:integration", "--", "--without-clipboard"], linux);
    if (!build) {
        notVerified("unit", "Release build failed");
        notVerified("integration", "Release build failed");
    }
    if (!linux) {
        notVerified("clipboard", "No proven clipboard isolation for Windows or macOS. Use the release verification procedure.");
    }
    const packaged = await npm("package", ["run", "package", "--", "--target", target]);
    let native = false;
    if (packaged && existsSync(vsix)) {
        const { verifyVsix } = await import("./verify-vsix.mjs");
        report.static = await verifyVsix(target, vsix);
        copyFileSync(vsix, join(evidence, artifactName));
        native = await npm("installed", ["run", "test:vsix", "--", target, vsix], linux);
        if (native) {
            const installed = JSON.parse(readFileSync(join(evidence, "installed/installed.json"), "utf8"));
            native = installed.sha === sha && installed.vsixSha256 === report.static.sha256
                && installed.os === process.platform && installed.cpu === process.arch;
            report.installedEvidence = native ? "pass" : "fail";
        }
    } else {
        notVerified("installed", "A statically verified VSIX is required");
    }
    if (runner === "windows-2025" && build) {
        await npm("performance", ["run", "test:performance"]);
    }
    report.lockfiles = sameInputs() ? "pass" : "fail";
    const failed = !build || !unit || !integration || !packaged || !native || report.lockfiles !== "pass"
        || report.commands.performance?.status === "fail";
    report.distribution = failed ? "fail" : linux && process.env.GITHUB_ACTIONS === "true" ? "pass" : "not-verified";
    process.exitCode = failed ? 1 : 0;
} catch (error) {
    report.distribution = "fail";
    report.error = error instanceof Error ? error.message : String(error);
    console.error(error);
    process.exitCode = 1;
} finally {
    save();
}
