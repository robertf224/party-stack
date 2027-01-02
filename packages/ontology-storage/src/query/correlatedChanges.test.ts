import { expect, test } from "vitest";
import { field, type Key, type Row } from "../model.js";
import { correlatedChanges } from "./correlatedChanges.js";

type Item = { group: number; text: string; rank: number };
const row = (key: number, group: number, text = "ok", rank = key): Row<Item> => ({
    key,
    value: { text, group, rank },
});

test("one child edit among 100,000 touches only its projected row and the parents with its join key", () => {
    let work = 0;
    const index = correlatedChanges<Item, string>(
        field("group"),
        field("group"),
        { orderBy: [{ field: field("rank") }] },
        ({ value }) => {
            work++;
            return value.text;
        }
    );
    const parents = new Map<Key, Row<Item>>();
    for (let i = 0; i < 1000; i++) parents.set(i, row(i, i));
    parents.set(-1, row(-1, 0));
    const { added } = index.parents(parents, parents.keys());
    const rows = Array.from({ length: 100_000 }, (_, i) => row(i, i % 1000));
    const affected = new Set<Key>();
    const invalidate = (key: Key) => affected.add(key);
    index.replace([...added.keys()], rows, invalidate);
    expect(work).toBe(rows.length);
    const initial = index.read(0);
    const unrelated = index.read(3);
    expect(initial).toHaveLength(100);
    work = 0;
    affected.clear();
    const edit = row(0, 0, "changed");
    index.update(new Map([[0, edit]]), new Map([[0, rows[0]]]), invalidate);
    expect(work).toBe(1);
    expect(affected).toEqual(new Set([0, -1]));
    expect(index.read(0)).toBe(index.read(-1));
    expect(index.read(0)[0]).toBe("changed");
    expect(initial[0]).toBe("ok");
    affected.clear();
    index.update(new Map([[0, row(0, 2, "moved", -1)]]), new Map([[0, edit]]), invalidate);
    expect(affected).toEqual(new Set([0, -1, 2]));
    expect(index.read(0)).toHaveLength(99);
    expect(index.read(2)[0]).toBe("moved");
    expect(index.read(3)).toBe(unrelated);
}, 20_000);

test("switching references between parents retains both child windows", () => {
    const parents = new Map<Key, Row<Item>>([
        [0, row(0, 0)],
        [1, row(1, 1)],
    ]);
    const index = correlatedChanges<Item, string>(field("group"), field("group"), {}, (r) => r.value.text);
    const { added } = index.parents(parents, parents.keys());
    index.replace([...added.keys()], [row(2, 0, "a"), row(3, 1, "b")], () => {});
    const a = index.read(0),
        b = index.read(1);
    parents.set(0, row(0, 1));
    parents.set(1, row(1, 0));
    expect(index.parents(parents, parents.keys())).toEqual({ added: new Map(), removed: [] });
    expect(index.read(0)).toBe(b);
    expect(index.read(1)).toBe(a);
});
