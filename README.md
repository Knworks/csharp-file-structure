# 🧩 C# File Structure

## 🏷️ Overview

C# File Structure is a VS Code extension in early development. It is designed to help you explore, navigate, and reorganize the active C#, XAML, or XML file from a single view.

## 🚀 Quick Start

The extension is currently in the design phase. Installation instructions will be available with the first release.

<!-- TODO: Add verified installation and startup steps when the extension is available. -->

## 🛠️ Development

Use VS Code Desktop 1.148.0 or later, Node.js 24.22.3, npm 11.19.1, and .NET SDK 10.0.404. The Node.js, npm, and .NET SDK versions are pinned by `package.json` and `global.json`.

1. Open the repository root in VS Code and run `npm ci` from that folder.
2. Press `F5` to run `npm run build`. When the build succeeds, VS Code opens a separate Extension Development Host window.
3. In that window, open a C#, XAML, or XML file and run **C# File Structure: Show Structure** from the Command Palette.

You can also build and test from the terminal. `npm test` and `npm run test:integration` run their own TypeScript builds.

```sh
npm run build
npm test
npm run test:integration
```

`npm run test:integration` downloads VS Code 1.148.0 into `.vscode-test/` and runs it with a temporary profile.

## ✨ Features

The first release is planned to include the following features.

- Browse and search a structure tree for the active file, then jump to a declaration or element in the editor.
- Move selected declarations or elements up or down in the source file.
- Create or remove C# `#region` blocks.
- Export the filtered tree to a file or copy it to the clipboard as plain text, XML, or HTML.

See the [requirements](docs/01_requirements.md) and [architecture](docs/02_architecture.md) for the planned behavior and design.

## 🪟 Views

The planned Structure view displays the active file as an expandable tree. It shows C# declarations and regions or the element hierarchy of a XAML or XML document.

## 📜 Licence

This project is licensed under the [MIT License](LICENSE).
