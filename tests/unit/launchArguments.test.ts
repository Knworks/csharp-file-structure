import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildLaunchArguments, runWithoutShell } from "../integration/launchArguments";

// Characters that cmd.exe expands or splits on, all legal in Windows directory names.
const hostileName = "cfs probe %CFS_PROBE_VAR% & ^ !x! 'q'";
const recordArgvScript = "require('node:fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2)))";

describe("buildLaunchArguments", () => {
    it("keeps every path as the value of exactly one argument", () => {
        const paths = {
            extensionDevelopmentPath: "C:\\Work Space\\repo",
            extensionTestsPath: "C:\\Work Space\\repo\\out\\suite\\index",
            userDataDir: "C:\\Temp\\p %PATH%\\user-data",
            extensionsDir: "C:\\Temp\\p %PATH%\\extensions",
        };
        const args = buildLaunchArguments(paths);
        assert.ok(args.includes(`--extensionDevelopmentPath=${paths.extensionDevelopmentPath}`));
        assert.ok(args.includes(`--extensionTestsPath=${paths.extensionTestsPath}`));
        assert.ok(args.includes(`--user-data-dir=${paths.userDataDir}`));
        assert.ok(args.includes(`--extensions-dir=${paths.extensionsDir}`));
        assert.ok(args.every((arg) => !arg.includes('"')));
    });
});

describe("runWithoutShell", () => {
    it("delivers paths with spaces and shell metacharacters unchanged and inside the given directory", async () => {
        const root = mkdtempSync(join(tmpdir(), "cfs-launch-test-"));
        try {
            const hostileDir = join(root, hostileName);
            mkdirSync(hostileDir);
            const recordFile = join(hostileDir, "argv.json");
            const args = buildLaunchArguments({
                extensionDevelopmentPath: join(hostileDir, "repo"),
                extensionTestsPath: join(hostileDir, "tests"),
                userDataDir: join(hostileDir, "user-data"),
                extensionsDir: join(hostileDir, "extensions"),
            });

            await runWithoutShell(
                process.execPath,
                ["-e", recordArgvScript, recordFile, ...args],
                { ...process.env, CFS_PROBE_VAR: "EXPANDED" },
            );

            assert.ok(existsSync(recordFile), "the child could not write inside the unmodified directory");
            assert.deepEqual(JSON.parse(readFileSync(recordFile, "utf8")), args);
            assert.ok(!JSON.stringify(args).includes("EXPANDED"));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("rejects when the process exits with a non-zero code", async () => {
        await assert.rejects(runWithoutShell(process.execPath, ["-e", "process.exit(3)"], process.env), /code 3/);
    });

    it("observes each child output stream so the test launcher can find the CDP endpoint", async () => {
        const output = { stdout: "", stderr: "" };
        await runWithoutShell(process.execPath, ["-e", "process.stdout.write('out'); process.stderr.write('err')"],
            process.env, (chunk, stream) => { output[stream] += chunk; });
        assert.deepEqual(output, { stdout: "out", stderr: "err" });
    });
});
