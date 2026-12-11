import { forEachChild } from "./demand.js";
/**
 * Static analysis of a screen's boundaries: which root queries each one waits on, which failures
 * those queries can raise, and which of them it catches. What no boundary catches reaches the
 * screen, the outermost boundary, which shows its catalog's loading and error views.
 *
 * A boundary waits on the roots its subtree reads (outside nested boundaries, which wait for
 * their own). A required root (`required(…)`: a row that must exist) can be `NotFound`; every
 * read can be `Unauthenticated`, `Forbidden`, `Unavailable` or `RateLimited`.
 */
import { screenQueries } from "./document.js";
import type { ReadFailure } from "./catalog.js";
import type { ScreenDocument, UiElement } from "./document.js";
import type { Expression } from "@party-stack/ontology-spec";

export const readFailures: readonly ReadFailure[] = [
    "NotFound",
    "Unauthenticated",
    "Forbidden",
    "Unavailable",
    "RateLimited",
];

export interface BoundaryAnalysis {
    /** The boundary element's ID; the screen's root element for the screen itself. */
    readonly element: string;
    /** The root queries this boundary waits on (read in its subtree, outside nested boundaries). */
    readonly roots: readonly string[];
    /** What those roots, and nested boundaries that don't catch it, can raise. */
    readonly raises: readonly ReadFailure[];
    /** What this boundary catches, by kind (`default` catches everything). */
    readonly catches: readonly (ReadFailure | "default")[];
    /** What it raises and doesn't catch: it reaches the enclosing boundary. */
    readonly uncaught: readonly ReadFailure[];
    /** Whether it shows its own loading view. */
    readonly loading: boolean;
}

export interface ScreenBoundaries {
    readonly boundaries: readonly BoundaryAnalysis[];
    /** What reaches the screen: the failures its catalog's error view must show. */
    readonly uncaught: readonly ReadFailure[];
    /** For each element ID, the boundary it belongs to. */
    readonly boundaryOf: Readonly<Record<string, string>>;
}

/** Root names an element's props, visibility and fallback read. */
function rootsRead(element: UiElement, roots: ReadonlySet<string>): Set<string> {
    const found = new Set<string>();
    const visit = (expression: Expression) => {
        if (expression.kind === "localReference" && roots.has(expression.value.name))
            found.add(expression.value.name);
        forEachChild(expression, visit);
    };
    const walk = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(walk);
        if (value === null || typeof value !== "object") return;
        if ("$expr" in value) return visit((value as { $expr: Expression }).$expr);
        Object.values(value).forEach(walk);
    };
    walk(element.props);
    walk(element.visible);
    return found;
}

/** Element IDs an element renders: its children, slots and fallback. */
function childrenOf(element: UiElement): string[] {
    const ids = [...(element.children ?? [])];
    if (element.fallback) ids.push(element.fallback);
    const walk = (value: unknown): void => {
        if (Array.isArray(value)) return value.forEach(walk);
        if (value === null || typeof value !== "object") return;
        if ("$elements" in value) return void ids.push(...(value as { $elements: string[] }).$elements);
        if ("$expr" in value || "$bind" in value || "$commands" in value) return;
        Object.values(value).forEach(walk);
    };
    walk(element.props);
    return ids;
}

const catchesOf = (element: UiElement): (ReadFailure | "default")[] => {
    const branches = (element.props?.catch ?? {}) as Record<string, unknown>;
    return Object.keys(branches).filter(
        (key): key is ReadFailure | "default" =>
            key === "default" || readFailures.includes(key as ReadFailure)
    );
};

export function analyzeBoundaries(screen: ScreenDocument): ScreenBoundaries {
    const queries = screenQueries(screen);
    const roots = new Set(queries.map((query) => query.name));
    // Only a required root's missing row is a failure; other single-row roots may be absent.
    const single = new Set(screen.required ?? []);
    void queries;
    const elements = screen.view.elements;
    const boundaryOf: Record<string, string> = {};
    const analyses: BoundaryAnalysis[] = [];

    /** Analyzes the boundary at `id` (or the screen at its root); returns what it doesn't catch. */
    const analyze = (id: string, isScreen: boolean): Set<ReadFailure> => {
        const read = new Set<string>();
        const raised = new Set<ReadFailure>();
        const visit = (elementId: string, top: boolean) => {
            const element = elements[elementId];
            if (!element) return;
            if (!top && element.type === "boundary") {
                for (const kind of analyze(elementId, false)) raised.add(kind);
                // Its loading and catch branches render in its place, in this boundary.
                const branches = [
                    element.props?.loading,
                    ...Object.values((element.props?.catch ?? {}) as Record<string, unknown>),
                ];
                for (const branch of branches)
                    for (const branchId of (branch as { $elements?: string[] } | undefined)?.$elements ?? [])
                        visit(branchId, false);
                return;
            }
            boundaryOf[elementId] = id;
            for (const root of rootsRead(element, roots)) read.add(root);
            // A boundary's own branches belong to the enclosing boundary (see above).
            if (top && element.type === "boundary") {
                for (const child of element.children ?? []) visit(child, false);
                return;
            }
            for (const child of childrenOf(element)) visit(child, false);
        };
        visit(id, true);
        for (const root of read) {
            for (const kind of readFailures) if (kind !== "NotFound" || single.has(root)) raised.add(kind);
        }
        const element = elements[id];
        const catches = !isScreen && element ? catchesOf(element) : [];
        const uncaught = catches.includes("default")
            ? []
            : [...raised].filter((kind) => !catches.includes(kind));
        analyses.push({
            element: id,
            roots: [...read].sort(),
            raises: readFailures.filter((kind) => raised.has(kind)),
            catches,
            uncaught: readFailures.filter((kind) => uncaught.includes(kind)),
            loading: !isScreen && Boolean(element?.props?.loading),
        });
        return new Set(uncaught);
    };
    // A screen whose root is a boundary is caught by it.
    const uncaught = analyze(screen.view.root, elements[screen.view.root]?.type !== "boundary");
    return {
        boundaries: analyses,
        uncaught: readFailures.filter((kind) => uncaught.has(kind)),
        boundaryOf,
    };
}
