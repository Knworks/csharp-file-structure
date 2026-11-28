param(
    [Parameter(Mandatory)][string]$Target,
    [Parameter(Mandatory)][string]$Path
)

$ErrorActionPreference = 'Stop'
$platforms = @{
    'win32-x64' = @{ Rid = 'win-x64'; Host = 'StructureAnalyzerPoc.exe'; Runtime = 'coreclr.dll'; Machine = 0x8664 }
    'win32-arm64' = @{ Rid = 'win-arm64'; Host = 'StructureAnalyzerPoc.exe'; Runtime = 'coreclr.dll'; Machine = 0xaa64 }
    'linux-x64' = @{ Rid = 'linux-x64'; Host = 'StructureAnalyzerPoc'; Runtime = 'libcoreclr.so'; Machine = 0x3e }
    'linux-arm64' = @{ Rid = 'linux-arm64'; Host = 'StructureAnalyzerPoc'; Runtime = 'libcoreclr.so'; Machine = 0xb7 }
    'darwin-x64' = @{ Rid = 'osx-x64'; Host = 'StructureAnalyzerPoc'; Runtime = 'libcoreclr.dylib'; Machine = 0x01000007 }
    'darwin-arm64' = @{ Rid = 'osx-arm64'; Host = 'StructureAnalyzerPoc'; Runtime = 'libcoreclr.dylib'; Machine = 0x0100000c }
}
$platform = $platforms[$Target]
if (!$platform) { throw "Unsupported target: $Target" }

$resolved = (Resolve-Path -LiteralPath $Path).Path
$zip = [System.IO.Compression.ZipFile]::OpenRead($resolved)
try {
    $analyzer = 'extension/analyzer'
    $files = @('extension.vsixmanifest', 'extension/package.json', 'extension/dist/extension.js',
        'extension/dist/client.js', 'extension/LICENSE.txt', "$analyzer/$($platform.Host)",
        "$analyzer/$($platform.Runtime)", "$analyzer/Microsoft.CodeAnalysis.CSharp.dll",
        "$analyzer/Microsoft.CodeAnalysis.dll", "$analyzer/StructureAnalyzerPoc.deps.json")
    foreach ($file in $files) {
        if (!$zip.GetEntry($file)) { throw "Missing zip entry: $file" }
    }
    if ($zip.Entries.FullName -cmatch '/(?:node_modules|src|Analyzer)/|/dist/(?:checks|host-test)\.js') {
        throw 'Unexpected build dependency, source or test in VSIX'
    }

    $manifestReader = [System.IO.StreamReader]::new($zip.GetEntry('extension.vsixmanifest').Open())
    try {
        [xml]$manifest = $manifestReader.ReadToEnd()
        if ($manifest.PackageManifest.Metadata.Identity.TargetPlatform -ne $Target) {
            throw 'VSIX manifest target mismatch'
        }
    } finally { $manifestReader.Dispose() }

    $depsReader = [System.IO.StreamReader]::new($zip.GetEntry("$analyzer/StructureAnalyzerPoc.deps.json").Open())
    try {
        $deps = $depsReader.ReadToEnd() | ConvertFrom-Json
        if (!$deps.runtimeTarget.name.EndsWith("/$($platform.Rid)")) { throw 'Runtime identifier mismatch' }
    } finally { $depsReader.Dispose() }

    $entry = $zip.GetEntry("$analyzer/$($platform.Host)")
    $hostReader = [System.IO.BinaryReader]::new($entry.Open())
    try { $header = $hostReader.ReadBytes(4096) } finally { $hostReader.Dispose() }
    $mode = ($entry.ExternalAttributes -shr 16) -band 0x1ff
    if ($Target.StartsWith('win32-')) {
        $peOffset = [BitConverter]::ToInt32($header, 0x3c)
        if ([BitConverter]::ToUInt16($header, 0) -ne 0x5a4d -or [BitConverter]::ToUInt32($header, $peOffset) -ne 0x4550) {
            throw 'Expected PE apphost'
        }
        $machine = [BitConverter]::ToUInt16($header, $peOffset + 4)
    } else {
        if (($mode -band 0x40) -eq 0) { throw 'Apphost is missing the Unix owner execute bit' }
        $magic = [BitConverter]::ToUInt32($header, 0)
        if ($Target.StartsWith('linux-') -and $magic -eq 0x464c457f) {
            $machine = [BitConverter]::ToUInt16($header, 18)
        } elseif ($Target.StartsWith('darwin-') -and $magic -eq 0xfeedfacfU) {
            $machine = [BitConverter]::ToUInt32($header, 4)
        } else {
            throw 'Unexpected Unix apphost format'
        }
    }
    if ($machine -ne $platform.Machine) { throw 'Apphost machine mismatch' }
    [pscustomobject]@{
        Target = $Target
        Rid = $platform.Rid
        Entries = $zip.Entries.Count
        Bytes = (Get-Item -LiteralPath $resolved).Length
        UnixMode = [Convert]::ToString($mode, 8)
    }
} finally { $zip.Dispose() }
