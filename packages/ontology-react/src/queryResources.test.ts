import { expect, test, vi } from "vite-plus/test";
import { QueryResources } from "./queryResources.js";
import type { LiveQuery, LiveQuerySnapshot } from "@party-stack/ontology";

function source() {
    let result: LiveQuerySnapshot<number> = { status: "loading" };
    const listeners = new Set<() => void>();
    const view: LiveQuery<number> = {
        getSnapshot: () => result,
        subscribe: (notify) => {
            if (typeof notify !== "function") throw new Error("Expected a store listener");
            listeners.add(notify);
            return () => listeners.delete(notify);
        },
    };
    return {
        view,
        listeners,
        resolve() {
            result = { status: "ready", data: 1, completeness: "complete" };
            for (const notify of listeners) notify();
        },
    };
}

test("two transitions can share a read until both abandon it", async () => {
    const owner = new QueryResources();
    const a = source(),
        b = source();
    const one = {},
        two = {};
    const release1 = owner.mount(one);
    const release2 = owner.mount(two);
    const first = owner.wait(one, a.view);
    expect(owner.wait(two, a.view)).toBe(first);
    expect(a.listeners.size).toBe(1);
    const second = owner.wait(one, b.view);
    expect(a.listeners.size).toBe(1);
    release2();
    await first;
    expect(a.listeners.size).toBe(0);
    expect(b.listeners.size).toBe(1);
    b.resolve();
    await second;
    const stop = b.view.subscribe(() => {});
    owner.claim(one, b.view);
    expect(b.listeners.size).toBe(1);
    release1();
    stop();
    expect(b.listeners.size).toBe(0);
    owner.dispose();
    owner.dispose();
});
test("a discarded render releases work even when no effect mounts or the result never arrives", async () => {
    vi.useFakeTimers();
    const owner = new QueryResources();
    try {
        const a = source(),
            b = source();
        const first = owner.wait({}, a.view);
        expect(owner.wait({}, a.view)).toBe(first);
        const second = owner.wait({}, b.view);
        a.resolve();
        await first;
        expect(a.listeners.size).toBe(1);
        await vi.advanceTimersByTimeAsync(5001);
        expect(a.listeners.size).toBe(0);
        expect(b.listeners.size).toBe(1);
        await vi.advanceTimersByTimeAsync(55000);
        await second;
        expect(b.listeners.size).toBe(0);
        const retry = owner.wait({}, b.view);
        expect(retry).not.toBe(second);
        expect(b.listeners.size).toBe(1);
        owner.dispose();
        await retry;
        expect(b.listeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        owner.dispose();
        vi.useRealTimers();
    }
});
