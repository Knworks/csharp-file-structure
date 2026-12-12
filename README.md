# 🧩 C# File Structure

## 🏷️ Overview

C# File Structure is a VS Code extension in early development. It helps you explore the active C#, XAML, or XML file, navigate its structure, and edit C# regions from a single view.

## 🚀 Quick Start

The extension is currently in the design phase. Installation instructions will be available with the first release.

<!-- TODO: Add verified installation and startup steps when the extension is available. -->

## 🛠️ Development

Use Node.js 24.24.0, npm 12.2.3, and .NET SDK 10.0.404 (pinned by `package.json` and `global.json`). After running `npm ci`, press F5 in VS Code to build and open the Extension Development Host. `npm test` and `npm run test:integration` also run their own TypeScript builds.

```sh
npm ci
npm run build
npm test
npm run test:integration
```

`npm run test:integration` downloads VS Code 1.148.0 into `.vscode-test/` and runs it with a temporary profile.

## ✨ Features

The first release is planned to include the following features.

- Browse and search a structure tree for the active file, then jump to a declaration or element in the editor.
- Select the previous or next visible item, including in filtered results and read-only files. Auto Navigate reveals its source location.
- Create or remove C# `#region` blocks.
- Export the filtered tree to a file or copy it to the clipboard as plain text, XML, or HTML.

See the [requirements](docs/01_requirements.md) and [architecture](docs/02_architecture.md) for the planned behavior and design.

## 🪟 Views

The Structure view displays the active file as a tree of C# declarations and regions or XAML and XML elements. All branches start expanded when a file is first shown. The extension interface is in English, and source names are displayed as written.

## ⚙️ Settings

Use `csharpFileStructure.showRegionFrames` to show or hide region frames. Frames are disabled by default.

In the Structure view, open **Color Settings** from the toolbar. Select an item and use the color swatch to open the color picker. Use **Reset to Theme Color** to clear the override. To enter a hex value directly, search for `@ext:knworks.csharp-file-structure colors` in VS Code's Settings editor. Both controls update the same user settings.

| Setting | Applies to |
| --- | --- |
| Colors: Icon Foreground | Default symbol icons |
| Colors: Field Icon Foreground | Field and constant icons |
| Colors: Property Icon Foreground | Property and indexer icons |
| Colors: Method Icon Foreground | Method and related icons |
| Colors: Region Foreground | Region names |
| Colors: Name Foreground | Names and signatures |
| Colors: Type Foreground | Return types and other trailing details |
| Colors: Region Border | Region frames |

## 📜 Licence

This project is licensed under the [MIT License](LICENSE).
