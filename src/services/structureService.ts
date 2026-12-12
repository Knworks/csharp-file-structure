import type { AnalysisResult, SourceRange, StructureNode } from "../models/analysis";
import type { SelectionMode, ToolbarAction, TreeKey, ViewRow, ViewState, ViewTarget } from "../models/viewProtocol";
import type { DocumentAnalysisState } from "./documentService";
import type { StructureExport } from "./structureExport";
import type { FilteredNode } from "./structureTree";
import { branchIds, displayRows, filterTree, matchTree } from "./structureTree";

export interface ViewDocument {
    readonly identity: object;
    readonly uri: string;
    readonly version: number;
    readonly filename: string;
    readonly path: string;
    readonly languageId: string;
    readonly readonly: boolean;
}

interface VisibleRow {
    readonly row: ViewRow;
    readonly parent: string | undefined;
    readonly index: number;
}

interface DocumentExpansion {
    readonly roots: readonly StructureNode[];
    readonly open: Set<string>;
    readonly version: number;
    readonly identity: object;
    readonly languageId: string;
}

const waiting = "現在の構造が確定していません";
const limitNames: Readonly<Record<string, string>> = {
    "document-limit": "文書サイズ", "depth-limit": "階層の深さ", "node-limit": "項目数",
};

/** Owns the view state and validates tree operations against the accepted analysis. */
export class StructureService {
    private readonly sessions = new Map<string, DocumentExpansion>();
    private document?: ViewDocument;
    private documentKey = 0;
    private revision = 0;
    private analysis: DocumentAnalysisState = { kind: "hidden" };
    private result?: AnalysisResult;
    private query = "";
    private normalOpen = new Set<string>();
    private searchOpen = new Set<string>();
    private selected = new Set<string>();
    private focus?: string;
    private anchor?: string;
    private scroll?: ViewState["scroll"];
    private rows: readonly ViewRow[] = [];
    private filteredRoots: readonly FilteredNode[] = [];
    private rowsVersion = 0;
    private matchCount = 0;
    private readonly visible = new Map<string, VisibleRow>();
    private readonly order: string[] = [];

    public update(document: ViewDocument | undefined, state: DocumentAnalysisState): void {
        const switched = this.document?.identity !== document?.identity || this.document?.languageId !== document?.languageId;
        const previous = this.analysis;
        if (switched) {
            this.documentKey++;
            this.result = undefined;
            this.query = "";
            this.selected.clear();
            this.anchor = undefined;
            this.focus = undefined;
            this.scroll = undefined;
        }
        if (switched || this.document?.version !== document?.version || previous.kind !== state.kind
            || (state.kind === "result" && (previous.kind !== "result" || previous.result !== state.result))) {
            this.revision++;
        }
        this.document = document;
        this.analysis = state;
        if (state.kind === "result" && state.result.status !== "error" && state.result !== this.result) {
            this.adopt(state.result);
        } else if (switched || state.kind === "unsupported" || state.kind === "failure"
            || (state.kind === "result" && state.result.status === "error")) {
            this.result = undefined;
            this.selected.clear();
            this.anchor = undefined;
            this.focus = undefined;
            this.scroll = undefined;
            this.rebuild();
        }
    }

    public state(autoNavigate: boolean): ViewState {
        const [message, statusIcon] = this.status();
        return {
            target: this.document ? { uri: this.document.uri, version: this.document.version, revision: this.revision } : null,
            documentKey: this.documentKey,
            filename: this.document?.filename ?? "",
            path: this.document?.path ?? "",
            message, statusIcon, retry: this.analysis.kind === "failure",
            searchable: this.searchable,
            interactive: this.interactive,
            query: this.query,
            rows: this.rows,
            rowsVersion: this.rowsVersion,
            selected: [...this.selected],
            focus: this.focus,
            scroll: this.scroll,
            matchCount: this.matchCount,
            autoNavigate,
            reasons: this.reasons(),
        };
    }

    public accepts(value: Record<string, unknown>): boolean {
        return this.document !== undefined && value.uri === this.document.uri
            && value.version === this.document.version && value.revision === this.revision;
    }

    /** Captures the same filtered tree used to derive the view, including collapsed rows. */
    public exportSnapshot(query: unknown): StructureExport | undefined {
        if (this.document && this.interactive && this.result?.status === "ok"
            && query === this.query && this.filteredRoots.length) {
            return { filename: this.document.filename, roots: this.filteredRoots };
        }
        return undefined;
    }

    public filter(value: string): void {
        const next = value.trim();
        if (!this.searchable || next === this.query) {
            return;
        }
        this.query = next;
        this.searchOpen = filterTree(this.result?.roots ?? [], this.query).paths;
        this.rebuild();
    }

    public expand(id: string): void {
        const entry = this.visible.get(id);
        if (!this.interactive || !entry?.row.children.length) {
            return;
        }
        if (this.expanded.has(id)) {
            this.expanded.delete(id);
        } else {
            this.expanded.add(id);
        }
        this.rebuild();
    }

    public expandAll(open: boolean): void {
        const action = open ? "expandAll" : "collapseAll";
        if (this.reasons()[action]) {
            return;
        }
        this.expanded.clear();
        if (open) {
            this.visitBranches(row => this.expanded.add(row.id));
        }
        this.rebuild();
    }

    public select(id: string, mode: SelectionMode): boolean {
        if (!this.interactive || !this.visible.has(id)) {
            return false;
        }
        if (mode === "range") {
            this.anchor ??= this.focus ?? id;
            const from = this.visible.get(this.anchor)?.index ?? 0;
            const to = this.visible.get(id)?.index ?? 0;
            this.selected = new Set(this.order.slice(Math.min(from, to), Math.max(from, to) + 1));
        } else if (mode === "toggle") {
            if (this.selected.delete(id)) {
                if (this.anchor === id) {
                    this.anchor = undefined;
                }
            } else {
                this.selected.add(id);
                this.anchor = id;
            }
        } else {
            this.selected = new Set([id]);
            this.anchor = id;
        }
        this.focus = id;
        return true;
    }

    public moveFocus(id: string, key?: TreeKey, range = false): void {
        const entry = this.visible.get(id);
        if (!this.interactive || !entry) {
            return;
        }
        let next: string | undefined = id;
        switch (key) {
            case "ArrowUp": next = this.order[entry.index - 1]; break;
            case "ArrowDown": next = this.order[entry.index + 1]; break;
            case "Home": next = this.order[0]; break;
            case "End": next = this.order.at(-1); break;
            case "ArrowLeft":
                if (entry.row.expanded && entry.row.children.length) {
                    this.expand(id);
                } else {
                    next = entry.parent;
                }
                break;
            case "ArrowRight":
                if (entry.row.expanded) {
                    next = entry.row.children[0]?.id;
                } else {
                    this.expand(id);
                }
                break;
        }
        if (next !== undefined) {
            if (range && (key === "ArrowDown" || key === "ArrowUp")) {
                this.anchor ??= id;
                this.select(next, "range");
            } else {
                this.focus = next;
            }
        }
    }

    /** Replaces the selection with the adjacent visible row without editing the document. */
    public stepSelection(direction: "previous" | "next"): string | undefined {
        const id = this.selectionDestination(direction);
        return id !== undefined && this.select(id, "single") ? id : undefined;
    }

    private selectionDestination(direction: "previous" | "next"): string | undefined {
        const focused = this.selected.size && this.focus ? this.visible.get(this.focus) : undefined;
        const step = direction === "previous" ? -1 : 1;
        return focused ? this.order[focused.index + step] : this.order.at(step === 1 ? 0 : -1);
    }

    public rememberScroll(id: string, offset: number): void {
        if (this.visible.has(id)) {
            this.scroll = { id, offset };
        }
    }

    public navigation(id: string, mode: "enter" | "doubleClick" | "automatic"): SourceRange | undefined {
        if (!this.interactive || !this.visible.has(id)) {
            return undefined;
        }
        if (mode === "enter" && (id !== this.focus || (this.selected.size !== 0
            && (this.selected.size !== 1 || !this.selected.has(id))))) {
            return undefined;
        }
        if (mode !== "automatic") {
            this.select(id, "single");
        }
        return this.findNode(id)?.node.selectionRange;
    }

    private get interactive(): boolean {
        return this.analysis.kind === "result" && this.analysis.result.status !== "error"
            && this.analysis.result.version === this.document?.version && this.analysis.result.uri === this.document?.uri;
    }

    private get searchable(): boolean {
        return this.interactive || (this.analysis.kind === "loading" && this.result !== undefined);
    }

    private get expanded(): Set<string> {
        return this.query ? this.searchOpen : this.normalOpen;
    }

    private adopt(result: AnalysisResult): void {
        const document = this.document;
        if (!document || result.uri !== document.uri || result.version !== document.version) {
            return;
        }
        const previousSession = this.sessions.get(result.uri);
        const session = previousSession?.languageId === document.languageId ? previousSession : undefined;
        const unchanged = session?.identity === document.identity && session.version === result.version;
        const previous = this.result;
        const matches = session && !unchanged ? matchTree(session.roots, result.roots) : new Map<string, string>();
        const mappedId = (id: string): string | undefined => unchanged ? id : matches.get(id);
        const remap = (ids: Iterable<string>): string[] => Array.from(ids).flatMap(id => mappedId(id) ?? []);
        this.normalOpen = new Set(session ? remap(session.open) : branchIds(result.roots));
        this.sessions.set(result.uri, { roots: result.roots, open: this.normalOpen, version: result.version,
            identity: document.identity, languageId: document.languageId });
        if (previous) {
            const selected = remap(this.selected);
            this.selected = new Set(selected.length === this.selected.size ? selected : []);
            this.anchor = this.selected.size && this.anchor ? mappedId(this.anchor) : undefined;
            this.focus = this.focus ? mappedId(this.focus) : undefined;
            const scrollId = this.scroll && mappedId(this.scroll.id);
            this.scroll = this.scroll && scrollId ? { id: scrollId, offset: this.scroll.offset } : undefined;
            this.searchOpen = new Set(remap(this.searchOpen));
            if (this.query && !unchanged) {
                const previousPaths = new Set(remap(filterTree(previous.roots, this.query).paths));
                for (const id of filterTree(result.roots, this.query).paths) {
                    if (!previousPaths.has(id)) {
                        this.searchOpen.add(id);
                    }
                }
            }
        } else {
            this.searchOpen = filterTree(result.roots, this.query).paths;
        }
        this.result = result;
        this.rebuild(previous !== undefined);
    }

    private rebuild(restoring = false): void {
        const oldFocus = this.focus;
        const oldScroll = this.scroll;
        const ancestors = (id: string | undefined): string[] => {
            const path: string[] = [];
            while (id !== undefined) {
                path.push(id);
                id = this.visible.get(id)?.parent;
            }
            return path;
        };
        const focusPath = restoring ? [oldFocus] : ancestors(oldFocus);
        const scrollPath = restoring ? [oldScroll?.id] : ancestors(oldScroll?.id);
        const filtered = filterTree(this.result?.roots ?? [], this.query);
        this.matchCount = filtered.count;
        this.filteredRoots = filtered.roots;
        this.rows = displayRows(filtered.roots, this.expanded, this.query);
        this.rowsVersion++;
        this.order.length = 0;
        this.visible.clear();
        const index = (rows: readonly ViewRow[], parent?: string): void => {
            for (const row of rows) {
                this.visible.set(row.id, { row, parent, index: this.order.length });
                this.order.push(row.id);
                if (row.expanded) {
                    index(row.children, row.id);
                }
            }
        };
        index(this.rows);
        const hidden = [...this.selected].filter(id => !this.visible.has(id));
        if (restoring && hidden.length) {
            this.selected.clear();
            this.anchor = undefined;
        } else {
            hidden.forEach(id => this.selected.delete(id));
        }
        if (this.anchor && !this.visible.has(this.anchor)) {
            this.anchor = undefined;
        }
        this.focus = focusPath.find(id => id !== undefined && this.visible.has(id)) ?? this.order[0];
        const scrollId = scrollPath.find(id => id !== undefined && this.visible.has(id));
        this.scroll = scrollId && oldScroll ? { id: scrollId, offset: oldScroll.offset } : undefined;
    }

    private visitBranches(visit: (row: ViewRow) => void, rows = this.rows): void {
        for (const row of rows) {
            if (row.children.length) {
                visit(row);
                this.visitBranches(visit, row.children);
            }
        }
    }

    private findNode(id: string, nodes = this.result?.roots ?? [], parent?: StructureNode):
        { node: StructureNode; siblings: readonly StructureNode[]; parent: StructureNode | undefined } | undefined {
        for (const node of nodes) {
            if (node.id === id) {
                return { node, siblings: nodes, parent };
            }
            const found = this.findNode(id, node.children, node);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    private containerOf(parent: StructureNode | undefined): StructureNode | undefined {
        while (parent?.kind === "Region") {
            parent = this.findNode(parent.id)?.parent;
        }
        return parent;
    }

    private reasons(): Record<ToolbarAction, string> {
        let canOpen = false;
        let canClose = false;
        if (this.interactive) {
            this.visitBranches(row => {
                canOpen ||= !row.expanded;
                canClose ||= row.expanded;
            });
        }
        const unavailable = !this.document ? "対象の文書がありません"
            : this.analysis.kind === "unsupported" ? "このファイル形式は対象外です"
                : this.interactive ? "" : waiting;
        const partial = unavailable || (this.result?.status === "partial" ? "構文に問題があります" : "");
        const edit = partial || (this.document?.readonly ? "読み取り専用の文書です"
            : this.query ? "検索中はソースを編集できません"
                : this.selected.size === 0 ? "項目を選択してください" : "");
        const reasons = {
            expandAll: canOpen ? "" : unavailable || "展開できる項目がありません",
            collapseAll: canClose ? "" : unavailable || "折りたためる項目がありません",
            previousItem: unavailable || (this.selectionDestination("previous") === undefined
                ? this.order.length ? "表示項目の先頭です" : "表示項目がありません" : ""),
            nextItem: unavailable || (this.selectionDestination("next") === undefined
                ? this.order.length ? "表示項目の末尾です" : "表示項目がありません" : ""),
            wrapRegion: edit,
            unwrapRegion: edit,
            export: partial || (this.filteredRoots.length ? "" : "出力できる構造がありません"),
        };
        if (edit) {
            return reasons;
        }
        const first = this.findNode(this.selected.values().next().value ?? "");
        if (!first) {
            return reasons;
        }
        const indices = first.siblings.flatMap((node, index) => this.selected.has(node.id) ? [index] : []);
        const start = indices[0] ?? 0;
        const end = indices.at(-1) ?? start;
        const continuous = indices.length === this.selected.size && end - start + 1 === indices.length;
        const csharp = first.node.kind !== "Element";
        const selection = first.siblings.slice(start, end + 1);
        const rangeReason = !continuous ? "同じ階層の連続した項目を選択してください"
            : this.selected.size > 128 ? "選択できる編集単位は128件までです" : "";
        const container = this.containerOf(first.parent);
        const inType = container !== undefined && ["ClassDeclaration", "StructDeclaration", "InterfaceDeclaration",
            "RecordDeclaration", "RecordStructDeclaration"].includes(container.kind);
        reasons.wrapRegion = !csharp ? "C#の文書が必要です" : rangeReason || (inType
            && selection.every(node => node.kind !== "Region" && node.kind !== "EnumMemberDeclaration")
            ? "" : "同じ階層の連続したC#メンバーを選択してください");
        reasons.unwrapRegion = !csharp ? "C#の文書が必要です" : first.node.kind === "Region" && this.selected.size === 1
            ? "" : "解除するRegionを1件選択してください";
        return reasons;
    }

    private status(): [string, ViewState["statusIcon"]] {
        switch (this.analysis.kind) {
            case "hidden": return ["", ""];
            case "unsupported": return this.document ? ["このファイル形式は対象外です", "circle-slash"]
                : ["エディタでC#、XAML、XMLファイルを開いてください", ""];
            case "loading": return [this.result ? "構造を更新中…" : "構造を解析中…", ""];
            case "failure": return ["構造を取得できませんでした", "warning"];
            case "result": {
                const { status, diagnostics, roots } = this.analysis.result;
                const limit = diagnostics.find(item => limitNames[item.code]);
                if (limit) {
                    return [`文書が解析上限を超えています（${limitNames[limit.code]}）`, "warning"];
                }
                if (status === "error") {
                    const format = this.document?.path.toLowerCase().endsWith(".xaml") || this.document?.languageId === "xaml"
                        ? "XAML" : "XML";
                    return [`${format}の構造を表示できません`, "warning"];
                }
                if (status === "partial") {
                    return [diagnostics.some(item => item.code === "crossing-region")
                        ? "宣言の境界と交差するRegionを除外しました。確認できた構造を表示しています"
                        : "構文に問題があります。確認できた構造を表示しています", "warning"];
                }
                return [roots.length ? "" : "表示できる構造はありません", ""];
            }
        }
    }
}
