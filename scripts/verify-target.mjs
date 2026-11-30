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

function query(executable, args) {
    return execFileSync(executable, args, { cwd: repository, encoding: "utf8", windowsHide: true }).trim();
}

const lockPaths = ["package.json", "package-lock.json", "analyzer/StructureAnalyzer/packages.lock.json",
    "analyzer/StructureAnalyzer/packages.publish.lock.json"];
const sha = query("git", ["rev-parse", "HEAD"]);
const expectedSha = process.env.MVP_VERIFICATION_SHA ?? (process.env.GITHUB_ACTIONS === "true" ? "" : sha);
if (!/^[0-9a-f]{40}$/.test(expectedSha)) {
    throw new Error("MVP_VERIFICATION_SHA must be a full lowercase Git commit SHA.");
}
const evidence = resolve(repository, "out", "verification", target, expectedSha);
const environment = { ...process.env, MVP_VERIFICATION_SHA: expectedSha, CSHARP_FILE_STRUCTURE_TEST_EVIDENCE: evidence };
mkdirSync(evidence, { recursive: true });
const version = JSON.parse(query("git", ["show", "HEAD:package.json"])).version;
const packageStem = `csharp-file-structure-${target}-${version}`;
const builtVsix = join(repository, `${packageStem}.vsix`);
const artifactName = `${packageStem}-${expectedSha}.vsix`;
const vsix = join(evidence, artifactName);
const report = {
    sha, expectedSha, target, runner, extensionVersion: version, vscode: "1.148.0", node: process.version,
    npm: query(process.execPath, [process.env.npm_execpath, "--version"]), dotnet: query("dotnet", ["--version"]),
    platform: process.platform, cpu: process.arch, machine: machine(), release: release(),
    image: { os: process.env.ImageOS, version: process.env.ImageVersion, runnerArch: process.env.RUNNER_ARCH },
    commands: {}, automatedVerification: "not-verified", distribution: "not-verified",
};

function save() {
    writeFileSync(join(evidence, "result.json"), JSON.stringify(report, null, 2) + "\n");
}

function sameInputs() {
    return expectedSha === query("git", ["rev-parse", "HEAD"])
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

function matchesEvidence(key, file, validate) {
    try {
        const result = JSON.parse(readFileSync(join(evidence, file), "utf8"));
        if (result.sha !== expectedSha || result.status !== "pass" || !validate(result)) {
            throw new Error(`Result did not match ${expectedSha} and the expected successful evidence.`);
        }
        report[key] = { status: "pass" };
        return true;
    } catch (error) {
        report[key] = { status: "fail", file, error: error.message };
        console.error(`${key} failed: ${error.message}`);
        return false;
    }
}

try {
    if (sha !== expectedSha) {
        throw new Error(`Checkout SHA ${sha} does not match verification SHA ${expectedSha}.`);
    }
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
        linux ? ["run", "test:integration"] : ["run", "test:integration", "--", "--without-clipboard"], linux)
        && matchesEvidence("integrationEvidence", "trusted/g3-f.json", result => result.cases.length === 6);
    if (!build) {
        notVerified("unit", "Release build failed");
        notVerified("integration", "Release build failed");
    }
    if (!linux) {
        notVerified("clipboard", "No proven clipboard isolation for Windows or macOS. Use the release verification procedure.");
    }
    const packaged = await npm("package", ["run", "package", "--", "--target", target]);
    let native = false;
    if (packaged && existsSync(builtVsix)) {
        const { verifyVsix } = await import("./verify-vsix.mjs");
        copyFileSync(builtVsix, vsix);
        report.static = { ...(await verifyVsix(target, vsix)), sha, artifactName };
        native = await npm("installed", ["run", "test:vsix", "--", target, vsix], linux);
        if (native) {
            native = matchesEvidence("installedEvidence", "installed/installed.json", installed =>
                installed.vsixSha256 === report.static.sha256
                && installed.vsixFile === artifactName && installed.edit === "pass" && installed.undo === "pass"
                && installed.os === process.platform && installed.cpu === process.arch);
        }
    } else {
        notVerified("installed", "A statically verified VSIX is required");
    }
    const performance = runner !== "windows-2025" || (build && await npm("performance", ["run", "test:performance"])
        && matchesEvidence("performanceEvidence", "performance/performance.json", result => result.failed.length === 0));
    report.lockfiles = sameInputs() ? "pass" : "fail";
    const failed = !build || !unit || !integration || !packaged || !native || report.lockfiles !== "pass"
        || !performance;
    report.automatedVerification = failed ? "fail" : "pass";
    process.exitCode = failed ? 1 : 0;
} catch (error) {
    report.automatedVerification = "fail";
    report.error = error instanceof Error ? error.message : String(error);
    console.error(error);
    process.exitCode = 1;
} finally {
    save();
}
