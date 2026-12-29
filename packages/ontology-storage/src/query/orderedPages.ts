import { Effect, Order } from "effect";
import * as BTree from "../memory/btree.js";

/** A page has at most one B-tree node's worth of values or child summaries.
 * Keep the root in its owning operator record so a small group costs no
 * extra read. No mutable tree identity survives a transaction. */
export type OrderedPage<A> =
    | { readonly kind: "leaf"; readonly items: readonly A[] }
    | { readonly kind: "branch"; readonly children: readonly Reference<A>[] };
interface Reference<A> {
    readonly id: string;
    readonly kind: OrderedPage<A>["kind"];
    readonly size: number;
    readonly maximum: A;
}
interface PageStorage<A, E> {
    readonly get: (
        ids: readonly string[]
    ) => Effect.Effect<{ get(id: string): OrderedPage<A> | undefined }, E>;
    readonly put: (id: string, page: OrderedPage<A>) => void;
    readonly remove: (id: string) => void;
}
type Node<A> = NonNullable<BTree.BTree<A>>;

/** Page the existing immutable order-statistics tree. Load the path for
 * each edit (and adjacent siblings for deletion), then use the same set,
 * remove and slice algorithms as resident indexes. Copy-on-write keeps
 * unopened subtrees reusable. Call finish after the last edit. */
export function orderedPages<A, E>(
    root: OrderedPage<A> | undefined,
    order: Order.Order<A>,
    storage: PageStorage<A, E>
) {
    const references = new WeakMap<Node<A>, Reference<A>>();
    const loaded = new Map<string, Node<A>>();
    const child = (ref: Reference<A>): Node<A> => {
        // Size and maximum are available on the parent. Only opening an
        // intersecting page requires its full contents.
        const { kind, size, maximum } = ref;
        const node: Node<A> =
            kind === "leaf"
                ? {
                      kind,
                      size,
                      maximum,
                      get items() {
                          const page = loaded.get(ref.id);
                          if (page?.kind !== "leaf") throw new Error("Unloaded leaf");
                          return page.items;
                      },
                  }
                : {
                      kind,
                      size,
                      maximum,
                      get children() {
                          const page = loaded.get(ref.id);
                          if (page?.kind !== "branch") throw new Error("Unloaded branch");
                          return page.children;
                      },
                      get maximums() {
                          const page = loaded.get(ref.id);
                          if (page?.kind !== "branch") throw new Error("Unloaded branch");
                          return page.maximums;
                      },
                  };
        references.set(node, ref);
        return node;
    };
    const decode = (page: OrderedPage<A>): Node<A> => {
        if (page.kind === "leaf")
            return {
                kind: page.kind,
                items: page.items,
                size: page.items.length,
                maximum: page.items.at(-1)!,
            };
        const children = page.children.map(child);
        return {
            kind: "branch",
            children,
            size: children.reduce((n, c) => n + c.size, 0),
            maximum: children.at(-1)!.maximum,
            maximums: children.map((c) => c.maximum),
        };
    };
    const hydrate = Effect.fnUntraced(function* (nodes: readonly Node<A>[]) {
        const ids: string[] = [];
        for (const node of nodes) {
            const ref = references.get(node);
            if (ref && !loaded.has(ref.id)) ids.push(ref.id);
        }
        if (!ids.length) return;
        const pages = yield* storage.get(ids);
        for (const id of ids) {
            const page = pages.get(id);
            if (!page) throw new Error("Missing ordered operator page");
            loaded.set(id, decode(page));
        }
    });
    let tree = root ? decode(root) : undefined;
    /** Batch point probes through the same copy-on-write tree. The projection
     * must preserve the index order. Read one batch of pages per tree level,
     * including when a key has no matching entry. */
    const lookup = Effect.fnUntraced(function* <K>(
        keys: readonly K[],
        compare: (value: A, key: K) => number
    ) {
        const matches = new Map<K, A>();
        if (!tree || !keys.length) return matches;
        let pending = new Map<Node<A>, readonly K[]>([[tree, keys]]);
        while (pending.size) {
            const next = new Map<Node<A>, K[]>();
            for (const [node, probes] of pending)
                for (const key of probes) {
                    if (compare(node.maximum, key) < 0) continue;
                    if (node.kind === "leaf") {
                        for (const value of node.items) {
                            const result = compare(value, key);
                            if (result === 0) matches.set(key, value);
                            if (result >= 0) break;
                        }
                    } else {
                        const child = node.children.find((c) => compare(c.maximum, key) >= 0)!;
                        const batch = next.get(child);
                        if (batch) batch.push(key);
                        else next.set(child, [key]);
                    }
                }
            if (next.size) yield* hydrate([...next.keys()]);
            pending = next;
        }
        return matches;
    });
    const edit = Effect.fnUntraced(function* (deleted: readonly A[], added: readonly A[]) {
        if (!tree && !deleted.length) {
            tree = BTree.fromSorted([...added].sort(order));
            return;
        }
        for (const removing of [true, false])
            for (const entry of removing ? deleted : added) {
                let current: BTree.BTree<A> = tree;
                while (current?.kind === "branch") {
                    let at = 0;
                    while (at < current.children.length - 1 && order(current.maximums[at]!, entry) < 0) at++;
                    yield* hydrate(
                        removing
                            ? current.children.slice(Math.max(0, at - 1), at + 2)
                            : [current.children[at]!]
                    );
                    current = current.children[at]!;
                }
                tree = removing ? BTree.remove(tree, entry, order) : BTree.set(tree, entry, order);
            }
    });
    const slice = Effect.fnUntraced(function* (start: number, end: number) {
        if (!tree || start >= end || start >= tree.size) return [];
        let pages = [{ node: tree, base: 0 }];
        while (pages.length) {
            const next: typeof pages = [];
            for (const { node, base } of pages) {
                if (node.kind === "leaf") continue;
                let offset = base;
                for (const child of node.children) {
                    if (offset >= end) break;
                    if (offset + child.size > start) next.push({ node: child, base: offset });
                    offset += child.size;
                }
            }
            if (next.length) yield* hydrate(next.map((p) => p.node));
            pages = next;
        }
        return BTree.slice(tree, start, end);
    });
    const finish = (): OrderedPage<A> | undefined => {
        const stale = new Set(loaded.keys());
        function keep(ref: Reference<A>) {
            if (!stale.delete(ref.id)) return;
            const node = loaded.get(ref.id)!;
            if (node.kind === "branch") for (const child of node.children) keep(references.get(child)!);
        }
        function save(node: Node<A>): OrderedPage<A> {
            if (node.kind === "leaf") return { kind: "leaf", items: node.items };
            return {
                kind: "branch",
                children: node.children.map((c) => {
                    const prior = references.get(c);
                    if (prior) {
                        keep(prior);
                        return prior;
                    }
                    const id = crypto.randomUUID();
                    storage.put(id, save(c));
                    return { id, kind: c.kind, size: c.size, maximum: c.maximum };
                }),
            };
        }
        const page = tree && save(tree);
        for (const id of stale) storage.remove(id);
        return page;
    };
    return {
        edit,
        lookup,
        slice,
        finish,
        get size() {
            return BTree.size(tree);
        },
    };
}
