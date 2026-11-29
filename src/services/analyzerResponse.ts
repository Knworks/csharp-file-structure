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

export function isEditPlan(value: unknown): value is EditPlan {
    return isObject(value) && typeof value.uri === "string" && typeof value.version === "number"
        && Array.isArray(value.replacements) && value.replacements.length === 0
        && Array.isArray(value.warnings) && value.warnings.length === 0
        && value.rejectionReason === "edit-not-implemented";
}
