export type SourceLanguage = "csharp" | "xaml" | "xml";

/** The exact editor text and version used by the analyzer. */
export interface DocumentSnapshot {
    readonly uri: string;
    readonly version: number;
    readonly language: SourceLanguage;
    readonly text: string;
    readonly eol: "lf" | "crlf";
}

/** Half-open range measured in UTF-16 code units. */
export interface SourceRange {
    readonly start: number;
    readonly end: number;
}

export interface XmlAttributeInfo {
    readonly name: string;
    readonly localName: string;
    readonly namespaceUri: string;
    readonly value: string;
}

export interface StructureNode {
    readonly id: string;
    readonly kind: string;
    readonly name: string;
    readonly selectionRange: SourceRange;
    readonly declarationRange: SourceRange;
    readonly editRange: SourceRange | null;
    readonly signature: string | null;
    readonly declaredType: string | null;
    readonly modifiers: readonly string[] | null;
    readonly namespaceUri: string | null;
    readonly attributes: readonly XmlAttributeInfo[] | null;
    readonly identifier: string | null;
    readonly startTagRange: SourceRange | null;
    readonly endTagRange: SourceRange | null;
    readonly children: readonly StructureNode[];
}

export interface AnalysisDiagnostic {
    readonly code: string;
    readonly range: SourceRange | null;
}

export interface AnalysisResult {
    readonly uri: string;
    readonly version: number;
    readonly roots: readonly StructureNode[];
    readonly diagnostics: readonly AnalysisDiagnostic[];
    readonly status: "ok" | "partial" | "error";
}

export type EditRequest = DocumentSnapshot & {
    readonly filtered: boolean;
    readonly operation:
        | { readonly kind: "move"; readonly ids: readonly string[]; readonly direction: "up" | "down" }
        | { readonly kind: "wrapRegion"; readonly ids: readonly string[]; readonly name: string }
        | { readonly kind: "unwrapRegion"; readonly ids: readonly [string] };
    readonly xsdText?: string;
};

export interface EditPlan {
    readonly uri: string;
    readonly version: number;
    readonly replacements: readonly { readonly range: SourceRange; readonly text: string }[];
    readonly warnings: readonly string[];
    readonly rejectionReason: string | null;
}
