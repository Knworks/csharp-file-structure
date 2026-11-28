import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "csharp-structure-export-probe-"));
try {
    const pending = join(directory, "pending");
    const target = join(directory, "target");
    const competing = join(directory, "competing");
    writeFileSync(pending, "generated", { flag: "wx" });
    writeFileSync(competing, "keep", { flag: "wx" });

    linkSync(pending, target);
    assert.equal(readFileSync(target, "utf8"), "generated");
    assert.throws(() => linkSync(pending, competing), { code: "EEXIST" });
    assert.equal(readFileSync(competing, "utf8"), "keep");
    console.log("EXPORT PASS exclusive link preserves the existing output");
} finally {
    rmSync(directory, { recursive: true });
}
