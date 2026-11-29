import type { AnalysisResult, EditPlan, StructureNode } from "../models/analysis";

/** Narrows untrusted JSON objects without accepting arrays. */
export function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRange(value: unknown, length: number): value is { start: number; end: number } {
    return isObject(value) && typeof value.start === "number" && typeof value.end === "number"
        && Number.isInteger(value.start) && Number.isInteger(value.end)
        && value.start >= 0 && value.start <= value.end && value.end <= length;
}

function optionalString(value: unknown): boolean {
    return value === null || typeof value === "string";
}

function validNode(value: unknown, length: number): value is StructureNode {
    return isObject(value) && typeof value.id === "string" && value.id.length > 0
        && typeof value.kind === "string" && typeof value.name === "string"
        && isRange(value.declarationRange, length) && isRange(value.selectionRange, length)
        && value.selectionRange.start >= value.declarationRange.start && value.selectionRange.end <= value.declarationRange.end
        && value.editRange === null
        && optionalString(value.signature) && optionalString(value.declaredType)
        && optionalString(value.namespaceUri) && optionalString(value.identifier)
        && (value.startTagRange === null || isRange(value.startTagRange, length))
        && (value.endTagRange === null || isRange(value.endTagRange, length))
        && (value.modifiers === null || (Array.isArray(value.modifiers) && value.modifiers.every(item => typeof item === "string")))
        && (value.attributes === null || (Array.isArray(value.attributes) && value.attributes.every(attribute =>
            isObject(attribute) && typeof attribute.name === "string" && typeof attribute.localName === "string"
            && typeof attribute.namespaceUri === "string" && typeof attribute.value === "string")))
        && Array.isArray(value.children);
}

// Only codes emitted by the product analyzer may reach the UI as diagnostics.
const diagnosticCode = /^(?:CS[0-9]{4}|crossing-region|depth-limit|node-limit|document-limit|invalid-xml-or-dtd|unmapped-tag)$/;

export function isAnalysisResult(value: unknown, length: number): value is AnalysisResult {
    if (!isObject(value) || typeof value.uri !== "string" || typeof value.version !== "number"
        || !Array.isArray(value.roots) || !Array.isArray(value.diagnostics)
        || !value.diagnostics.every(diagnostic => isObject(diagnostic) && typeof diagnostic.code === "string"
            && diagnosticCode.test(diagnostic.code) && (diagnostic.range === null || isRange(diagnostic.range, length)))
        || (value.status === "ok" ? value.diagnostics.length !== 0
            : value.status === "partial" ? value.diagnostics.length === 0
                : value.status !== "error" || value.roots.length !== 0 || value.diagnostics.length === 0)) {
        return false;
    }

    const ids = new Set<string>();
    function validChildren(children: readonly unknown[], depth: number): boolean {
        for (const node of children) {
            if (depth > 64 || ids.size === 10_000 || !validNode(node, length) || ids.has(node.id)) {
                return false;
            }
            ids.add(node.id);
            if (!validChildren(node.children, depth + 1)) {
                return false;
            }
        }
        return true;
    }

    return validChildren(value.roots, 1);
}

const rejectionCode = /^(?:filtered|non-region-directive|crossing-region|invalid-source|invalid-selection|different-parent|non-contiguous|root|boundary|implicit-enum-value|initializer-order|unsupported-csharp-unit|xml-space|mixed-content|xml-sibling-trivia|xaml-resource-order|ambiguous-edit-range|csharp-required|invalid-region-name|unsupported-region-selection|invalid-unwrap-selection|unchanged|reparse-mismatch|xsd-invalid)$/;
const warningCode = /^(?:csharp-order|xaml-order|xml-order|xsd-not-evaluated|xsd-valid)$/;

export function isEditPlan(value: unknown, length: number): value is EditPlan {
    if (!isObject(value) || typeof value.uri !== "string" || !Number.isSafeInteger(value.version)
        || !Array.isArray(value.replacements) || !Array.isArray(value.warnings)) {
        return false;
    }
    if (typeof value.rejectionReason === "string") {
        return rejectionCode.test(value.rejectionReason) && value.replacements.length === 0 && value.warnings.length === 0;
    }
    const [replacement] = value.replacements;
    return value.rejectionReason === null && value.replacements.length === 1
        && isObject(replacement) && isRange(replacement.range, length) && replacement.range.start < replacement.range.end
        && typeof replacement.text === "string" && replacement.text.length <= 262_144
        && value.warnings.length <= 2 && value.warnings.every(code => typeof code === "string" && warningCode.test(code));
}
