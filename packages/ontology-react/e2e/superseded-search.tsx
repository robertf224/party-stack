import { collectionOptions, DbClient, eq, type InitialQueryBuilder } from "@tanstack/db";
import { DbProvider, useLiveSuspenseQuery } from "@tanstack/react-db";
import { Suspense, useDeferredValue, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

// A search over an on-demand source whose loads stay pending until the test resolves them,
// like a provider fetch. Each load records whether it was aborted and unloaded.
type Row = { id: string; group: string };
const loads: { group: string; aborted: boolean; unloaded: boolean; resolve: () => void }[] = [];
const groupOf = (where: unknown) => /"value":"([^"]*)"/.exec(JSON.stringify(where))?.[1] ?? "";
let write!: (rows: Row[]) => void;
const rows = collectionOptions({
    id: "superseded-search-items",
    getKey: (row: Row) => row.id,
    syncMode: "on-demand",
    sync: {
        sync: ({ begin, write: put, commit, markReady }) => {
            write = (values) => {
                begin();
                for (const value of values) put({ type: "insert", value });
                void commit();
            };
            markReady();
            return {
                loadSubset: (options) => {
                    const group = groupOf(options.where);
                    return new Promise<void>((resolve) => {
                        const load = {
                            group,
                            aborted: false,
                            unloaded: false,
                            resolve: () => {
                                write([{ id: `${group}-1`, group }]);
                                resolve();
                            },
                        };
                        options.signal?.addEventListener("abort", () => {
                            load.aborted = true;
                        });
                        loads.push(load);
                    });
                },
                unloadSubset: (options) => {
                    const group = groupOf(options.where);
                    for (const load of loads) if (load.group === group) load.unloaded = true;
                },
            };
        },
    },
});
const search = (group: string) => ({
    query: (q: InitialQueryBuilder) =>
        q
            .from({ row: rows })
            .where(({ row }) => eq(row.group, group))
            .select(({ row }) => ({ id: row.id })),
});
function Results({ group }: { group: string }) {
    const { data } = useLiveSuspenseQuery(search(group));
    return <output data-testid="results">{`${group}:${data.length}`}</output>;
}
let type!: (text: string) => void;
function App({ client }: { client: DbClient }) {
    const [text, setText] = useState("a");
    useEffect(() => {
        type = setText;
    }, []);
    const deferred = useDeferredValue(text);
    return (
        <DbProvider client={client}>
            <Suspense fallback={<output data-testid="pending">Pending</output>}>
                <Results group={deferred} />
            </Suspense>
        </DbProvider>
    );
}
if (typeof document !== "undefined") {
    const client = new DbClient();
    const root = createRoot(document.getElementById("root")!);
    root.render(<App client={client} />);
    Reflect.set(window, "searchFixture", {
        type: (text: string) => type(text),
        resolve: (group: string) => {
            for (const load of loads) if (load.group === group && !load.aborted) load.resolve();
        },
        loads: () => loads.map(({ group, aborted, unloaded }) => ({ group, aborted, unloaded })),
        close: async () => {
            root.unmount();
            await client.cleanup();
        },
    });
}
