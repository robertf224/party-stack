import { Suspense } from "react";
import { renderToString } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { useLiveQuery, useLiveSuspenseQuery } from "./liveQuery.js";
import type { LiveQuery } from "@party-stack/ontology";

test("server rendering consumes a preloaded view or suspends without starting demand", () => {
    const subscribe = vi.fn(() => () => {});
    const pending: LiveQuery<string> = { getSnapshot: () => ({ status: "loading" }), subscribe };
    const ready: LiveQuery<string> = {
        getSnapshot: () => ({ status: "ready", data: "confirmed", completeness: "complete" }),
        subscribe,
    };
    function Contents({ query }: { query: LiveQuery<string> }) {
        const snapshot = useLiveQuery(query);
        const result = useLiveSuspenseQuery(query);
        return <p>{snapshot.status + " " + result.data}</p>;
    }
    expect(renderToString(<Contents query={ready} />)).toContain("ready confirmed");
    expect(
        renderToString(
            <Suspense fallback="loading">
                <Contents query={pending} />
            </Suspense>
        )
    ).toContain("loading");
    expect(subscribe).not.toHaveBeenCalled();
});
