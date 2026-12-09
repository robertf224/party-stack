import { Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { expect, test } from "vite-plus/test";
import { useLiveQuery, useLiveQueryState } from "./liveQuery.js";
import type { LiveQuery, LiveQueryState } from "@party-stack/ontology";

/** A handle whose state the test sets. */
function handle<T>() {
    let state: LiveQueryState<T> = { status: "loading" };
    const listeners = new Set<() => void>();
    let settle!: (value: T) => void;
    const ready = new Promise<T>((resolve) => (settle = resolve));
    const query: LiveQuery<T> = {
        get: () => state,
        subscribe: (listener) => (listeners.add(listener), () => listeners.delete(listener)),
        ready,
    };
    return {
        query,
        resolve: (data: T) => {
            state = { status: "ready", data };
            settle(data);
            for (const listener of listeners) listener();
        },
    };
}

test("useLiveQuery suspends until the first result, then renders it", async () => {
    const tasks = handle<string[]>();
    function Tasks() {
        const { data, stale } = useLiveQuery(tasks.query);
        return <p>{`${data.join(", ")}${stale ? " (stale)" : ""}`}</p>;
    }
    const rendering = prerender(
        <Suspense fallback={<p>Loading</p>}>
            <Tasks />
        </Suspense>
    );
    setTimeout(() => tasks.resolve(["Draft", "Review"]), 10);
    const { prelude } = await rendering;
    expect(await new Response(prelude).text()).toBe("<!--$--><p>Draft, Review</p><!--/$-->");
});

test("useLiveQueryState reports loading without suspending, and errors as state", () => {
    const loading = handle<number>();
    const failed: LiveQuery<number> = {
        get: () => ({ status: "error", error: new Error("Denied") }),
        subscribe: () => () => {},
        ready: Promise.reject(new Error("Denied")).catch(() => 0),
    };
    function State({ query }: { readonly query: LiveQuery<number> }) {
        const state = useLiveQueryState(query);
        return <p>{state.status === "error" ? String(state.error) : state.status}</p>;
    }
    expect(renderToStaticMarkup(<State query={loading.query} />)).toBe("<p>loading</p>");
    expect(renderToStaticMarkup(<State query={failed} />)).toBe("<p>Error: Denied</p>");
});
