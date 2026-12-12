export interface ViewRow {
    readonly id: string;
    readonly kind: string;
    readonly label: string;
    readonly detail: string;
    readonly title: string;
    readonly matchLabel: boolean;
    readonly matchDetail: boolean;
    readonly directMatch: boolean;
    readonly children: readonly ViewRow[];
    readonly expanded: boolean;
}

export interface ViewTarget {
    readonly uri: string;
    readonly version: number;
    readonly revision: number;
}

export type ToolbarAction = "expandAll" | "collapseAll" | "previousItem" | "nextItem"
    | "wrapRegion" | "unwrapRegion" | "export";

export type EditAction = Extract<ToolbarAction, "wrapRegion" | "unwrapRegion">;
export type DialogAction = EditAction | "export";

export interface ViewState {
    readonly target: ViewTarget | null;
    readonly documentKey: number;
    readonly filename: string;
    readonly path: string;
    readonly message: string;
    readonly statusIcon: "" | "warning" | "circle-slash";
    readonly retry: boolean;
    readonly searchable: boolean;
    readonly interactive: boolean;
    readonly query: string;
    readonly matchCount: number;
    readonly rows: readonly ViewRow[];
    readonly rowsVersion: number;
    readonly selected: readonly string[];
    readonly focus: string | undefined;
    readonly scroll: { readonly id: string; readonly offset: number } | undefined;
    readonly autoNavigate: boolean;
    readonly reasons: Readonly<Record<ToolbarAction, string>>;
}

export type HostMessage = {
    readonly type: "state" | "structure" | "error";
    readonly state: ViewState;
    readonly showRegionFrames: boolean;
    readonly colors: Readonly<Record<string, string>>;
    readonly editStatus?: string;
    readonly finishedAction?: DialogAction;
};

export type SelectionMode = "single" | "toggle" | "range";
export type TreeKey = "ArrowUp" | "ArrowDown" | "Home" | "End" | "ArrowLeft" | "ArrowRight";

export type ViewMessage = { readonly type: "ready" | "toggleAutoNavigate" }
    | { readonly type: "setViewColor"; readonly name: string; readonly value: string }
    | (ViewTarget & (
        | { readonly type: "retry" }
        | { readonly type: "export"; readonly query: string }
        | { readonly type: "wrapRegion" | "unwrapRegion"; readonly ids: readonly string[] }
        | { readonly type: "stepSelection"; readonly direction: "previous" | "next" }
        | { readonly type: "filter"; readonly query: string }
        | { readonly type: "select"; readonly id: string; readonly mode: SelectionMode }
        | { readonly type: "navigate"; readonly id: string; readonly mode: "enter" | "doubleClick" }
        | { readonly type: "expand"; readonly id: string }
        | { readonly type: "expand"; readonly all: "open" | "close" }
        | { readonly type: "focus"; readonly id: string; readonly key?: TreeKey; readonly range?: boolean }
        | { readonly type: "scroll"; readonly id: string; readonly offset: number }
    ));
