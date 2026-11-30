const targets = new Map([
    ["win32-x64", { rid: "win-x64", format: "PE", machine: 0x8664, runtime: "coreclr.dll" }],
    ["win32-arm64", { rid: "win-arm64", format: "PE", machine: 0xaa64, runtime: "coreclr.dll" }],
    ["linux-x64", { rid: "linux-x64", format: "ELF", machine: 0x3e, runtime: "libcoreclr.so" }],
    ["linux-arm64", { rid: "linux-arm64", format: "ELF", machine: 0xb7, runtime: "libcoreclr.so" }],
    ["darwin-x64", { rid: "osx-x64", format: "Mach-O", machine: 0x01000007, runtime: "libcoreclr.dylib" }],
    ["darwin-arm64", { rid: "osx-arm64", format: "Mach-O", machine: 0x0100000c, runtime: "libcoreclr.dylib" }],
]);

/** Resolves the runtime identifier and native file expectations for a VSIX target. */
export function getTarget(name) {
    const target = targets.get(name);
    if (!target) {
        throw new Error(`Supported VSIX targets: ${[...targets.keys()].join(", ")}`);
    }
    return { ...target, appHost: target.format === "PE" ? "StructureAnalyzer.exe" : "StructureAnalyzer" };
}
