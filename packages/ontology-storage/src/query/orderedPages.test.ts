import { it } from "@effect/vitest";
import { Effect, Order } from "effect";
import { orderedPages, type OrderedPage } from "./orderedPages.js";

it.effect(
    "cold rank updates keep unopened pages, collapse roots, and free every obsolete page",
    ({ expect }) =>
        Effect.gen(function* () {
            const pages = new Map<string, OrderedPage<number>>();
            let reads = 0;
            let root: OrderedPage<number> | undefined;
            const open = () =>
                orderedPages(root, Order.Number, {
                    get: (ids) =>
                        Effect.sync(() => {
                            reads += ids.length;
                            return new Map(ids.map((id) => [id, structuredClone(pages.get(id)!)]));
                        }),
                    put: (id, page) => {
                        pages.set(id, structuredClone(page));
                    },
                    remove: (id) => {
                        expect(pages.delete(id)).toBe(true);
                    },
                });
            const input = Array.from({ length: 4096 }, (_, i) => i);
            const initial = open();
            yield* initial.edit([], input);
            root = initial.finish();
            expect(pages.size).toBeGreaterThan(100);
            const probes = open();
            expect(yield* probes.lookup([-1, 17, 18, 18, 4095, 4096], Order.Number)).toEqual(
                new Map([
                    [17, 17],
                    [18, 18],
                    [4095, 4095],
                ])
            );
            expect(reads).toBeLessThan(8);
            reads = 0;
            const cold = open();
            yield* cold.edit([17], [9999]);
            expect(yield* cold.slice(1999, 2002)).toEqual([2000, 2001, 2002]);
            expect(reads).toBeLessThan(16);
            root = cold.finish();
            input.splice(17, 1);
            input.push(9999);
            // Alternate deleting through the left and right edges to force borrowing
            // from both sides, root collapse and cross-leaf range reads.
            let i = 0;
            while (input.length) {
                const index = open();
                const change = input.splice(i++ % 2 === 0 ? 0 : Math.max(input.length - 39, 0), 39);
                yield* index.edit(change, []);
                expect(index.size).toEqual(input.length);
                expect(yield* index.slice(0, 40)).toEqual(input.slice(0, 40));
                root = index.finish();
            }
            expect(root).toBeUndefined();
            expect(pages.size).toBe(0);
        })
);

it.effect("a growing, sparsely edited tree agrees with sorting on each reopen", ({ expect }) =>
    Effect.gen(function* () {
        let root: OrderedPage<number> | undefined;
        const pages = new Map<string, OrderedPage<number>>();
        const values = new Set<number>();
        for (let i = 0; i < 180; i++) {
            const tree = orderedPages(root, Order.Number, {
                get: () => Effect.succeed(pages),
                put: (id, page) => {
                    pages.set(id, page);
                },
                remove: (id) => {
                    pages.delete(id);
                },
            });
            const adds = Array.from({ length: 21 }, (_, j) => ((i * 21 + j) * 9829) % 5113);
            const deletes = Array.from({ length: 7 }, (_, j) => ((i * 7 + j) * 1333) % 5113);
            for (const v of deletes) values.delete(v);
            for (const v of adds) values.add(v);
            yield* tree.edit(deletes, adds);
            const check = [...adds, ...deletes, -1, 6000];
            expect(yield* tree.lookup(check, Order.Number)).toEqual(
                new Map(check.filter((k) => values.has(k)).map((k) => [k, k]))
            );
            const mid = Math.floor(tree.size / 2);
            expect(tree.size).toEqual(values.size);
            expect(yield* tree.slice(mid, mid + 30)).toEqual(
                [...values].sort(Order.Number).slice(mid, mid + 30)
            );
            root = tree.finish();
        }
    })
);
