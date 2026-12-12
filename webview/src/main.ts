import type { DialogAction, HostMessage, ToolbarAction, TreeKey, ViewMessage, ViewRow, ViewState, ViewTarget } from "../../src/models/viewProtocol";

declare function acquireVsCodeApi(): { postMessage(message: ViewMessage): void };

const vscode = acquireVsCodeApi();
const filename = element("filename");
const search = element("search", HTMLInputElement);
const clear = element("clear", HTMLButtonElement);
const retry = element("retry", HTMLButtonElement);
const toolbar = element("toolbar");
const toolbarReason = element("toolbar-reason");
const tree = element("tree");
const scroller = element("tree-scroll");
const auto = element("autoNavigate", HTMLButtonElement);
const autoIcon = element("autoNavigate-icon");
const openColors = element("openColors", HTMLButtonElement);
const colorDialog = element("color-dialog", HTMLDialogElement);
const colorName = element("color-name", HTMLSelectElement);
const colorValue = element("color-value", HTMLInputElement);
const resetColor = element("resetColor", HTMLButtonElement);
const controls = Array.from(toolbar.querySelectorAll("button"));
const toolbarActions: readonly ToolbarAction[] = ["expandAll", "collapseAll", "previousItem", "nextItem", "wrapRegion", "unwrapRegion", "export"];
const treeKeys: readonly string[] = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"];
const icons: Readonly<Record<string, string>> = {
    NamespaceDeclaration: "symbol-namespace", FileScopedNamespaceDeclaration: "symbol-namespace",
    ClassDeclaration: "symbol-class", RecordDeclaration: "symbol-class", RecordStructDeclaration: "symbol-struct",
    InterfaceDeclaration: "symbol-interface", StructDeclaration: "symbol-struct", EnumDeclaration: "symbol-enum",
    EnumMemberDeclaration: "symbol-enum-member", DelegateDeclaration: "symbol-function",
    MethodDeclaration: "symbol-method", ConstructorDeclaration: "symbol-method", DestructorDeclaration: "symbol-method",
    FieldDeclaration: "symbol-field", ConstantDeclaration: "symbol-constant", PropertyDeclaration: "symbol-property",
    IndexerDeclaration: "symbol-property", EventDeclaration: "symbol-event", EventFieldDeclaration: "symbol-event",
    OperatorDeclaration: "symbol-operator", ConversionOperatorDeclaration: "symbol-operator",
    Element: "code",
};

let state: ViewState | undefined;
let composing = false;
let lastSentQuery: string | undefined;
let lastSentRevision: number | undefined;
let needsTreeFocus = false;
let dialogFocus: DialogAction | undefined;
const items = new Map<string, HTMLElement>();
const visibleIds: string[] = [];

function element(id: string): HTMLElement;
function element<T extends HTMLElement>(id: string, type: { new(): T }): T;
function element(id: string, type = HTMLElement): HTMLElement {
    const node = document.getElementById(id);
    if (!(node instanceof type)) {
        throw new Error(`Missing view control ${id}`);
    }
    return node;
}

function setText(node: HTMLElement, value: string): void {
    if (node.textContent !== value) {
        node.textContent = value;
    }
}

function showText(node: HTMLElement, value: string): void {
    setText(node, value);
    node.hidden = !value;
}

type WithoutTarget<T> = T extends ViewTarget ? Omit<T, keyof ViewTarget> : never;

function send(message: WithoutTarget<ViewMessage>): void {
    if (state?.target) {
        vscode.postMessage({ ...message, ...state.target });
    }
}

function commitSearch(): void {
    const query = search.value.trim();
    if (!composing && state?.searchable && (query !== lastSentQuery || state.target?.revision !== lastSentRevision)) {
        lastSentQuery = query;
        lastSentRevision = state.target?.revision;
        send({ type: "filter", query });
    }
    clear.disabled = search.disabled || search.value.length === 0;
}

function clearSearch(): void {
    search.value = "";
    commitSearch();
    search.focus();
}

function render(next: ViewState): void {
    const previous = state;
    const switched = next.documentKey !== previous?.documentKey;
    const revisionChanged = next.target?.revision !== previous?.target?.revision;
    const treeFocused = tree.contains(document.activeElement);
    const restoreFocus = treeFocused && document.hasFocus();
    state = next;

    if (switched || !previous?.searchable && !composing && lastSentQuery === undefined) {
        search.value = next.query;
        composing = false;
        lastSentQuery = undefined;
    }
    search.disabled = !next.searchable;
    if (revisionChanged && lastSentQuery !== undefined && search.value.trim() !== next.query && !composing) {
        commitSearch();
    }
    clear.disabled = search.disabled || !search.value;
    if (clear.disabled && document.activeElement === clear && !search.disabled) {
        search.focus();
    }

    filename.hidden = !next.filename;
    setText(element("filename-text"), next.filename);
    filename.title = next.path;
    filename.setAttribute("aria-label", next.path);
    element("search-notice").hidden = !next.query;
    setText(element("message"), next.message);
    element("document-status").hidden = !next.message;
    const statusIcon = element("status-icon");
    statusIcon.hidden = !next.statusIcon;
    statusIcon.className = next.statusIcon ? `codicon codicon-${next.statusIcon}` : "";
    showText(element("match-count"), next.query && next.searchable
        ? next.matchCount ? `${next.matchCount} ${next.matchCount === 1 ? "match" : "matches"}` : "No matching items." : "");
    retry.hidden = !next.retry;
    auto.setAttribute("aria-pressed", String(next.autoNavigate));
    auto.title = `Auto Navigate: ${next.autoNavigate ? "On" : "Off"}`;
    autoIcon.className = next.autoNavigate ? "codicon codicon-go-to-file" : "codicon codicon-list-selection";
    for (const action of toolbarActions) {
        const button = element(action, HTMLButtonElement);
        const reason = next.reasons[action];
        button.setAttribute("aria-disabled", String(Boolean(reason)));
        setText(element(`${action}-reason`), reason);
        const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
        button.title = reason ? `${label} — ${reason}` : label;
    }
    updateToolbarReason();

    if (next.rowsVersion !== previous?.rowsVersion) {
        items.clear();
        visibleIds.length = 0;
        const fragment = document.createDocumentFragment();
        renderRows(next.rows, fragment, 1);
        tree.replaceChildren(fragment);
        const scrollIndex = next.scroll ? visibleIds.indexOf(next.scroll.id) : -1;
        scroller.scrollTop = switched || scrollIndex < 0 ? 0 : scrollIndex * 24 + (next.scroll?.offset ?? 0);
    }
    tree.hidden = next.rows.length === 0;
    tree.setAttribute("aria-disabled", String(!next.interactive));
    const selected = new Set(next.selected);
    for (const [id, item] of items) {
        item.setAttribute("aria-selected", String(selected.has(id)));
        item.tabIndex = next.interactive && id === next.focus ? 0 : -1;
    }
    const focus = next.focus ? items.get(next.focus) : undefined;
    if (restoreFocus && next.interactive && focus) {
        if (document.activeElement !== focus) {
            focus.focus({ preventScroll: true });
        }
        if (needsTreeFocus || next.focus !== previous?.focus && !revisionChanged) {
            focus.firstElementChild?.scrollIntoView({ block: "nearest" });
        }
    } else if (focus && (next.focus !== previous?.focus || next.selected[0] !== previous?.selected[0])
        && (document.activeElement?.id === "previousItem" || document.activeElement?.id === "nextItem")) {
        focus.firstElementChild?.scrollIntoView({ block: "nearest" });
    } else if (restoreFocus && tree.hidden) {
        (search.disabled ? controls.find(button => button.tabIndex === 0) : search)?.focus();
    }
    needsTreeFocus = false;
}

function renderRows(rows: readonly ViewRow[], parent: HTMLElement | DocumentFragment, depth: number): void {
    rows.forEach((row, index) => {
        const isRegion = row.kind === "Region";
        const item = document.createElement("div");
        item.className = `indent-${Math.min(depth - 1, 6)}`;
        item.classList.toggle("region", isRegion);
        item.dataset.id = row.id;
        item.setAttribute("role", "treeitem");
        const kind = row.kind.replace(/Declaration$/, "").replace(/([a-z])([A-Z])/g, "$1 $2");
        item.setAttribute("aria-label", `${kind} ${row.label}${row.detail ? ` ${row.detail}` : ""}`);
        item.setAttribute("aria-level", String(depth));
        item.setAttribute("aria-posinset", String(index + 1));
        item.setAttribute("aria-setsize", String(rows.length));
        if (row.children.length) {
            item.setAttribute("aria-expanded", String(row.expanded));
        }
        const line = document.createElement("div");
        line.className = "row";
        line.title = row.title;
        line.setAttribute("aria-hidden", "true");
        const disclosure = document.createElement("span");
        disclosure.className = row.children.length
            ? `disclosure codicon codicon-chevron-${row.expanded ? "down" : "right"}` : "disclosure";
        line.append(disclosure);
        if (!isRegion) {
            const kindIcon = document.createElement("span");
            kindIcon.className = `kind-icon codicon codicon-${icons[row.kind] ?? "symbol-misc"}`;
            line.append(kindIcon);
        }
        const text = document.createElement("span");
        text.className = "row-text";
        appendLabel(text, row.label, row.matchLabel, row.directMatch && !row.matchLabel && !row.matchDetail);
        if (row.detail) {
            const detail = document.createElement("span");
            detail.className = "row-detail";
            appendLabel(detail, row.detail, row.matchDetail, false);
            text.append(detail);
        }
        line.append(text);
        item.append(line);
        parent.append(item);
        items.set(row.id, item);
        visibleIds.push(row.id);
        if (row.expanded && row.children.length) {
            const group = document.createElement("div");
            group.setAttribute("role", "group");
            renderRows(row.children, group, depth + 1);
            item.append(group);
        }
    });
}

function appendLabel(parent: HTMLElement, value: string, highlight: boolean, markWhole: boolean): void {
    if (!highlight && !markWhole) {
        parent.append(value);
        return;
    }

    const query = state?.query.toLowerCase() ?? "";
    const folded = value.toLowerCase();
    const start = highlight && query ? folded.indexOf(query) : -1;
    const mark = document.createElement("mark");
    if (start < 0) {
        mark.textContent = value;
        parent.append(mark);
    } else {
        const end = start + query.length;
        const range = folded.length === value.length ? { start, end } : originalMatchRange(value, start, end);
        mark.textContent = value.slice(range.start, range.end);
        parent.append(value.slice(0, range.start), mark, value.slice(range.end));
    }
}

/** Maps a folded match back to whole source characters, including expansions such as İ. */
function originalMatchRange(value: string, start: number, end: number): { start: number; end: number } {
    let foldedOffset = 0;
    let sourceOffset = 0;
    let sourceStart: number | undefined;
    for (const character of value) {
        foldedOffset += character.toLowerCase().length;
        if (foldedOffset > start) {
            sourceStart ??= sourceOffset;
        }
        sourceOffset += character.length;
        if (foldedOffset >= end) {
            break;
        }
    }
    return { start: sourceStart ?? start, end: sourceOffset };
}

function updateToolbarReason(): void {
    const button = document.activeElement;
    const reasonId = button instanceof HTMLElement && toolbar.contains(button) ? button.getAttribute("aria-describedby") : null;
    showText(toolbarReason, reasonId ? element(reasonId).textContent ?? "" : "");
}

function updateColorPicker(): void {
    const name = colorName.value;
    const custom = tree.style.getPropertyValue(`--structure-${name}`);
    const theme = getComputedStyle(tree).getPropertyValue(`--vscode-csharpFileStructure-${name}`).trim();
    colorValue.value = custom || (/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/iu.test(theme) ? theme.slice(0, 7) : "#000000");
    resetColor.disabled = !custom;
}

function rowFromEvent(event: Event): HTMLElement | undefined {
    return event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[role=treeitem]") ?? undefined : undefined;
}

controls[0]?.setAttribute("tabindex", "0");
toolbar.addEventListener("focusin", event => {
    for (const button of controls) {
        button.tabIndex = button === event.target ? 0 : -1;
    }
    updateToolbarReason();
});
toolbar.addEventListener("focusout", () => queueMicrotask(updateToolbarReason));
toolbar.addEventListener("keydown", event => {
    const index = controls.findIndex(button => button === event.target);
    if (index < 0 || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
    }
    let next: number;
    switch (event.key) {
        case "ArrowLeft": next = (index + controls.length - 1) % controls.length; break;
        case "ArrowRight": next = (index + 1) % controls.length; break;
        case "Home": next = 0; break;
        case "End": next = controls.length - 1; break;
        default: return;
    }
    event.preventDefault();
    controls[next]?.focus();
});

toolbar.addEventListener("click", event => {
    const button = event.target instanceof HTMLElement ? event.target.closest("button") : null;
    if (!button || button.getAttribute("aria-disabled") === "true") {
        return;
    }
    switch (button.id) {
        case "expandAll": send({ type: "expand", all: "open" }); break;
        case "collapseAll": send({ type: "expand", all: "close" }); break;
        case "autoNavigate": vscode.postMessage({ type: "toggleAutoNavigate" }); break;
        case "openColors":
            updateColorPicker();
            colorDialog.showModal();
            break;
        case "export":
            if (!composing) {
                commitSearch();
                dialogFocus = button.id;
                send({ type: "export", query: search.value.trim() });
            }
            break;
        case "previousItem":
        case "nextItem":
            send({ type: "stepSelection", direction: button.id === "previousItem" ? "previous" : "next" });
            break;
        case "wrapRegion":
        case "unwrapRegion":
            if (state) {
                dialogFocus = button.id;
                send({ type: button.id, ids: state.selected });
            }
            break;
    }
});

colorDialog.addEventListener("close", () => openColors.focus());
colorName.addEventListener("change", updateColorPicker);
colorValue.addEventListener("change", () => {
    vscode.postMessage({ type: "setViewColor", name: colorName.value, value: colorValue.value });
    updateColorPicker();
});
resetColor.addEventListener("click", () =>
    vscode.postMessage({ type: "setViewColor", name: colorName.value, value: "" }));

document.addEventListener("focusin", event => {
    if (dialogFocus && event.target !== element(dialogFocus) && event.target !== document.body) {
        dialogFocus = undefined;
    }
});

search.addEventListener("compositionstart", () => { composing = true; });
search.addEventListener("compositionend", () => { composing = false; commitSearch(); });
search.addEventListener("input", event => {
    if (!(event instanceof InputEvent) || !event.isComposing) {
        commitSearch();
    }
});
search.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && !composing && search.value) {
        event.preventDefault();
        event.stopPropagation();
        clearSearch();
    }
});
clear.addEventListener("click", clearSearch);
retry.addEventListener("click", () => send({ type: "retry" }));

tree.addEventListener("click", event => {
    const item = rowFromEvent(event);
    if (!item?.dataset.id || !state?.interactive || event.detail > 1) {
        return;
    }
    const id = item.dataset.id;
    if (event.target instanceof HTMLElement && event.target.closest(".disclosure") && item.hasAttribute("aria-expanded")) {
        send({ type: "focus", id });
        send({ type: "expand", id });
    } else {
        const mac = navigator.platform.startsWith("Mac");
        const mode = event.shiftKey ? "range" : (mac ? event.metaKey : event.ctrlKey) ? "toggle" : "single";
        send({ type: "select", id, mode });
    }
});

tree.addEventListener("dblclick", event => {
    const item = rowFromEvent(event);
    const id = item?.dataset.id;
    if (id && state?.interactive && !event.ctrlKey && !event.metaKey && !event.shiftKey
        && !(item?.hasAttribute("aria-expanded") && event.target instanceof HTMLElement && event.target.closest(".disclosure"))) {
        send({ type: "navigate", id, mode: "doubleClick" });
    }
});

tree.addEventListener("keydown", event => {
    const id = rowFromEvent(event)?.dataset.id;
    if (!id || !state?.interactive || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) {
        return;
    }
    if (treeKeys.includes(event.key)) {
        send({ type: "focus", id, key: event.key as TreeKey, range: event.shiftKey });
        needsTreeFocus = true;
    } else if (event.key === " ") {
        send({ type: "select", id, mode: "toggle" });
    } else if (event.key === "Enter") {
        send({ type: "navigate", id, mode: "enter" });
    } else {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
});

scroller.addEventListener("scroll", () => {
    const index = Math.floor(scroller.scrollTop / 24);
    const id = visibleIds[index];
    if (id) {
        send({ type: "scroll", id, offset: scroller.scrollTop - index * 24 });
    }
});

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
    if (event.data?.type === "state" || event.data?.type === "structure" || event.data?.type === "error") {
        const { state: next, showRegionFrames, colors, editStatus, finishedAction } = event.data;
        tree.classList.toggle("show-region-frames", showRegionFrames);
        let colorsChanged = false;
        for (const [name, color] of Object.entries(colors)) {
            const property = `--structure-${name}`;
            if (tree.style.getPropertyValue(property) !== color) {
                tree.style.setProperty(property, color);
                colorsChanged = true;
            }
        }
        if (colorsChanged && colorDialog.open) {
            updateColorPicker();
        }
        render(next);
        showText(element("edit-status"), editStatus ?? "");
        if (finishedAction && dialogFocus === finishedAction) {
            dialogFocus = undefined;
            const button = element(finishedAction);
            if (document.activeElement === button || document.activeElement === document.body) {
                const row = next.interactive && next.focus ? items.get(next.focus) : undefined;
                const target = next.reasons[finishedAction] ? row ?? search : button;
                if (target === search && search.disabled) {
                    button.focus();
                } else {
                    target.focus();
                }
            }
        }
    }
});
vscode.postMessage({ type: "ready" });
