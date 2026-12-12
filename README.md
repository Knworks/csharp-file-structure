# 🧩 C# File Structure

## 🏷️ Overview

C# File Structure adds a searchable sidebar for the C#, XAML, or XML file you are editing in Visual Studio Code. See how declarations and elements are nested, jump to their source, and organize C# members with `#region` blocks.

![C# File Structure showing the expanded regions of OrderSummary.cs with the CalculateTotal method selected](docs/images/overview.png)

## 🚀 Quick Start

Use desktop VS Code 1.148.0 or later. Each VSIX includes the analyzer and its .NET runtime, so you can use the extension without installing .NET or a separate C# extension.

1. Install [C# File Structure](https://marketplace.visualstudio.com/items?itemName=knworks.csharp-file-structure) from the Marketplace or search for `@id:knworks.csharp-file-structure` in the VS Code Extensions view.
2. Open a `.cs`, `.xaml`, or `.xml` file and select **C# File Structure** in the Activity Bar. The tree appears beside the editor.

If you have a local VSIX, select the package for your operating system and CPU, then run **Extensions: Install from VSIX...** in the Command Palette.

| Desktop platform | x64 VSIX target | Arm64 VSIX target |
| --- | --- | --- |
| Windows 11 | `win32-x64` | `win32-arm64` |
| macOS 15 | `darwin-x64` | `darwin-arm64` |
| Ubuntu 24.04 LTS | `linux-x64` | `linux-arm64` |

VS Code for the Web, Remote windows, and Alpine Linux are outside the supported desktop targets. For building from source, see the [build and verification guide](docs/06_release_verification.md).

See the [change log](CHANGELOG.md) for release history.

## ✨ Features

- **Browse the active file.** See C# declarations and regions or nested XAML and XML elements, including unsaved changes.
- **Search and navigate.** Use **Search structure** to find an item. Click a row or use **Previous Item** and **Next Item** to step through visible results. **Auto Navigate** reveals the selected item in the editor.
- **Manage C# regions.** Use **Wrap in Region** for one member or consecutive members under the same parent. Select a region and use **Unwrap Region** to remove its directives while keeping its contents. Clear the search before editing regions.
- **Export structure.** Use **Export…** to save or copy the current search results as plain text, XML, or HTML. With the search cleared, export the full tree.

## 🪟 Views

The **C# File Structure** view follows the active editor. All branches start expanded when a file first appears. Use **Expand All** and **Collapse All** in the toolbar to change the level of detail. The interface is in English, and names from your source appear as written.

## ⌨️ Commands

| Command Palette command | Action |
| --- | --- |
| **C# File Structure: Show Structure** | Open the sidebar and focus the Structure view. |

## ⚙️ Settings

In VS Code Settings, search for `@ext:knworks.csharp-file-structure` to see the extension's settings.

| Setting | Default | What it controls |
| --- | --- | --- |
| `csharpFileStructure.autoNavigate` | On | Reveal the source when you click a row or use **Previous Item** or **Next Item**. |
| `csharpFileStructure.showRegionFrames` | Off | Draw a frame around each C# region and its visible contents. |
| `csharpFileStructure.colors.*` | Theme colors | Customize symbol icons, region names and borders, names and signatures, and return types or other trailing details. |

For a visual color picker, open **Color Settings** in the view toolbar, select a target, and click the color swatch. Use **Reset to Theme Color** to clear its override. You can also enter a hex value in VS Code Settings.

![The Color Settings dialog with a target selector, color swatch, and Reset to Theme Color button](docs/images/color-settings.png)

## 📜 Licence

The original C# File Structure code and documentation are licensed under the [MIT License](LICENSE).

- The extension and screenshots use [VS Code Codicons by Microsoft and contributors](https://github.com/microsoft/vscode-codicons) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Both extension icons use [`type-hierarchy`](https://github.com/microsoft/vscode-codicons/blob/main/src/icons/type-hierarchy.svg) widened by approximately 10%. The Activity Bar icon is scaled to 24 px. The Marketplace icon uses a light glyph and a navy background on a 256 px PNG. Codicons code is under the MIT License. The VSIX includes both licence texts in `dist/webview/`.
- The VSIX bundles [.NET Runtime](https://github.com/dotnet/runtime) and [Roslyn](https://github.com/dotnet/roslyn), both under the MIT License. Their licence texts and third-party notices are included in `licenses/`.
