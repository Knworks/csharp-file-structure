import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { quotePathForLaunch } from "../integration/launchArguments";

describe("quotePathForLaunch", () => {
    it("wraps a Windows path with spaces so the shell passes it as one argument", () => {
        assert.equal(quotePathForLaunch("C:\\Work Space\\repo", "win32"), '"C:\\Work Space\\repo"');
    });

    it("leaves paths unchanged where VS Code is spawned without a shell", () => {
        assert.equal(quotePathForLaunch("/work space/repo", "linux"), "/work space/repo");
    });

    it("rejects a Windows path that contains a double quote", () => {
        assert.throws(() => quotePathForLaunch('C:\\a"b', "win32"));
    });
});
