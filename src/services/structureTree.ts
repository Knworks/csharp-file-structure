import type { StructureNode } from "../models/analysis";
import type { ViewRow } from "../models/viewProtocol";

export interface FilteredNode {
    readonly node: StructureNode;
    readonly children: readonly FilteredNode[];
    readonly direct: boolean;
    readonly matchingAttribute: string | undefined;
}

export interface TreeIdentity extends Pick<StructureNode, "id" | "kind" | "name" | "signature" | "declaredType"
    | "namespaceUri" | "identifier"> {
    readonly children: readonly TreeIdentity[];
}

/** Keeps only the fields needed to match nodes across document versions. */
export function captureTreeIdentity(nodes: readonly StructureNode[]): TreeIdentity[] {
    return nodes.map(({ id, kind, name, signature, declaredType, namespaceUri, identifier, children }) =>
        ({ id, kind, name, signature, declaredType, namespaceUri, identifier, children: captureTreeIdentity(children) }));
}

/** Returns the IDs of every node that can be expanded. */
export function* branchIds(nodes: readonly StructureNode[]): IterableIterator<string> {
    for (const node of nodes) {
        if (node.children.length > 0) {
            yield node.id;
            yield* branchIds(node.children);
        }
    }
}

/** Preserves original order and includes descendants of a direct match. */
export function filterTree(roots: readonly StructureNode[], query: string): {
    roots: readonly FilteredNode[];
    count: number;
    paths: Set<string>;
} {
    const needle = query.toLowerCase();
    const paths = new Set<string>();
    let count = 0;

    function filter(nodes: readonly StructureNode[], inherited: boolean): FilteredNode[] {
        return nodes.flatMap(node => {
            const attribute = needle && node.attributes?.find(item =>
                [item.name, item.localName, item.value].some(value => value.toLowerCase().includes(needle)));
            const direct = Boolean(needle && (attribute || [node.name, node.kind, node.signature, node.declaredType]
                .some(value => value?.toLowerCase().includes(needle))));
            if (direct) {
                count++;
            }
            const children = filter(node.children, inherited || direct);
            if (children.some(child => child.direct || paths.has(child.node.id))) {
                paths.add(node.id);
            }
            if (!needle || inherited || direct || children.length > 0) {
                return [{ node, children, direct, matchingAttribute: attribute ? attribute.name : undefined }];
            }
            return [];
        });
    }

    return { roots: filter(roots, false), count, paths };
}

/** Matches only unique siblings whose parent also matched uniquely. IDs are snapshot-local. */
export function matchTree(before: readonly TreeIdentity[], after: readonly TreeIdentity[]): Map<string, string> {
    const matches = new Map<string, string>();

    function uniqueSiblings(nodes: readonly TreeIdentity[]): Map<string, TreeIdentity | undefined> {
        const siblings = new Map<string, TreeIdentity | undefined>();
        for (const node of nodes) {
            const key = JSON.stringify([node.kind, node.name, node.signature, node.declaredType, node.namespaceUri, node.identifier]);
            siblings.set(key, siblings.has(key) ? undefined : node);
        }
        return siblings;
    }

    function match(oldNodes: readonly TreeIdentity[], newNodes: readonly TreeIdentity[]): void {
        const newSiblings = uniqueSiblings(newNodes);
        for (const [key, oldNode] of uniqueSiblings(oldNodes)) {
            const newNode = newSiblings.get(key);
            if (oldNode && newNode) {
                matches.set(oldNode.id, newNode.id);
                match(oldNode.children, newNode.children);
            }
        }
    }

    match(before, after);
    return matches;
}

export function displayRows(nodes: readonly FilteredNode[], expanded: ReadonlySet<string>, query: string): ViewRow[] {
    const needle = query.toLowerCase();
    return nodes.map(({ node, children, direct, matchingAttribute }) => {
        const label = node.kind === "Region" ? `#region ${node.name}` : node.signature ?? node.name;
        const baseDetail = node.identifier ?? node.declaredType ?? "";
        const extraAttribute = matchingAttribute && !baseDetail.toLowerCase().includes(needle);
        const detail = extraAttribute ? [baseDetail, `Attribute ${matchingAttribute}`].filter(Boolean).join(" · ") : baseDetail;
        return {
            id: node.id,
            kind: node.kind,
            label,
            detail,
            title: [label, detail, node.namespaceUri].filter(Boolean).join("\n"),
            directMatch: direct,
            matchLabel: direct && label.toLowerCase().includes(needle),
            matchDetail: direct && (Boolean(extraAttribute) || detail.toLowerCase().includes(needle)),
            expanded: expanded.has(node.id),
            children: displayRows(children, expanded, query),
        };
    });
}
