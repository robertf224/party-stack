import { expect, test } from "vitest";
import { field, type Key, type Row } from "../model.js";
import { existenceChanges } from "./existenceChanges.js";

type Item = { owner?: string; title?: string };
const input = () => ({ current: new Map<Key, Row<Item>>(), before: new Map<Key, Row<Item> | undefined>() });
function edit(rows: ReturnType<typeof input>, key: Key, value?: Item) {
    if (!rows.before.has(key)) rows.before.set(key, rows.current.get(key));
    if (value) rows.current.set(key, { key, value });
    else rows.current.delete(key);
}

test("a title edit or a replacement witness among 100,000 rows never revisits all owners", () => {
    const parents = input(),
        tasks = input();
    let reads = 0;
    const item = (id: string) => ({
        get owner() {
            reads++;
            return id;
        },
    });
    for (let i = 0; i < 100000; i++) {
        const id = String(i);
        parents.current.set(id, { key: id, value: {} });
        tasks.current.set(i, { key: i, value: item(id) });
    }
    const state = existenceChanges(undefined, field("owner"));
    state.start(parents, tasks);
    expect(reads).toBe(100000);
    const change = () => {
        reads = 0;
        const dirty = new Set<Key>();
        state.update(parents, tasks, dirty);
        parents.before.clear();
        tasks.before.clear();
        return [reads, [...dirty].sort((a, b) => String(a).localeCompare(String(b)))];
    };
    edit(tasks, 7, item("7"));
    expect(change()).toEqual([2, []]);
    edit(tasks, 7);
    edit(tasks, "other", item("7"));
    expect(change()).toEqual([2, []]);
    edit(tasks, "other", item("1"));
    expect(change()).toEqual([2, ["7"]]);
    expect(state.has(parents.current.get("7")!)).toBe(false);
    edit(tasks, 1);
    expect(change()).toEqual([1, []]);
    edit(tasks, "other");
    expect(change()).toEqual([1, ["1"]]);
});
test("a shared join fans out only across a count boundary, after applying parent moves", () => {
    const parents = input(),
        tasks = input();
    edit(parents, 1, { owner: "a" });
    edit(parents, 2, { owner: "a" });
    edit(parents, 3, { owner: "b" });
    edit(tasks, 1, { owner: "a" });
    const state = existenceChanges(field("owner"), field("owner"), 1);
    state.start(parents, tasks);
    parents.before.clear();
    tasks.before.clear();
    const dirty = new Set<Key>();
    const has = (id: Key) => state.has(parents.current.get(id)!);
    expect(has(1)).toBe(false);
    edit(parents, 2, { owner: "b" });
    edit(parents, 3, { owner: "a" });
    edit(tasks, 2, { owner: "a" });
    state.update(parents, tasks, dirty);
    expect(dirty).toEqual(new Set([1, 3]));
    expect([1, 2, 3].map(has)).toEqual([true, false, true]);
    dirty.clear();
    parents.before.clear();
    tasks.before.clear();
    edit(tasks, 3, { owner: "a" });
    state.update(parents, tasks, dirty);
    expect(dirty.size).toBe(0);
});
