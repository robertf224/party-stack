import { createOntologyReplica } from "@party-stack/ontology";
import { eq, queryBuilder } from "@party-stack/ontology/query";
import { Effect } from "effect";
import { StrictMode, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { executeAction } from "../../ontology-backend/lib/actions.js";
import { ownedFixture } from "../../ontology-backend/lib/testing.js";
import { Type, ObjectEdit, Expression, type OntologyIR } from "../../ontology-spec/lib/index.js";
import * as Memory from "../../ontology-storage/lib/memory/tables.js";
import { OntologyProvider, useLiveSuspenseQuery } from "../src/index.js";

type Item = { id: string; title: string; group: string };
type Definition = {
    objectTypes: { Item: { primaryKey: "id"; properties: Item } };
    actionTypes: { put: { parameters: Item } };
    functions: {};
};
const params = new URLSearchParams(location.search);
const property = (name: string) => ({ name, displayName: name, type: Type.string({}) });
const ir: OntologyIR = {
    types: [],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: [property("id"), property("title"), property("group")],
        },
    ],
    actionTypes: [
        {
            name: "put",
            displayName: "Put",
            parameters: [property("id"), property("title"), property("group")],
            program: {
                kind: "atomic",
                edits: [
                    ObjectEdit.createObject({
                        objectType: "Item",
                        values: ["id", "title", "group"].map((name) => ({
                            property: [name],
                            value: Expression.inputReference({ name }),
                        })),
                    }),
                ],
            },
        },
    ],
};
const sdk = await createOntologyReplica<Definition>({
    ir,
    backend: Effect.gen(function* () {
        return yield* ownedFixture({
            namespace: "generic-owner",
            ir,
            tables: yield* Memory.make(),
            mutators: {
                put: (tx, request) =>
                    executeAction({ ir, tx, request }).pipe(Effect.map((execution) => execution.result)),
            },
        });
    }),
    writes: { defaultVisibility: "optimistic" },
});
const tasks = queryBuilder<Definition>().from({ item: "Item" });
const detail = (id: string) =>
    tasks
        .where(({ item }) => eq(item.id, id))
        .select(({ item }) => ({ title: item.title }))
        .first();
const inventory = tasks.where(({ item }) => eq(item.group, "a")).select(({ item }) => ({ id: item.id }));
const records: {
    id: string;
    start: number;
    commit?: number;
    fallback?: number;
}[] = [];
const writes: Promise<unknown>[] = [];
const handles: ReturnType<typeof openDetail>[] = [];
const openDetail = (id: string) => sdk.liveQuery(detail(id));
let releasePreload: (() => void) | undefined;
async function select(setId: (id: string) => void) {
    const id = String(records.length);
    records.push({ id, start: performance.now() });
    const write = sdk.actions.put({ id, title: "Item " + id, group: "a" });
    writes.push(write);
    const handle = openDetail(id);
    handles.push(handle);
    if (params.has("preload")) {
        await new Promise<void>((resolve, reject) => {
            releasePreload = handle.subscribe({
                onData: (row) => {
                    if (row) resolve();
                },
                onError: reject,
            });
        });
    }
    setId(id);
}
function Detail({ id }: { id: string }) {
    const input = useRef<HTMLInputElement>(null);
    const { data } = useLiveSuspenseQuery(detail(id));
    useLayoutEffect(() => {
        if (!data) return;
        const record = records.at(-1)!;
        record.commit = performance.now() - record.start;
        input.current?.focus();
    }, [id, data]);
    // Release only after the hook has installed its own subscription.
    useEffect(() => {
        releasePreload?.();
        releasePreload = undefined;
    }, []);
    return <input ref={input} aria-label="Item title" value={data?.title ?? ""} readOnly />;
}
function Pending() {
    useLayoutEffect(() => {
        const record = records.at(-1)!;
        record.fallback = performance.now() - record.start;
    }, []);
    return <span data-testid="detail-pending">Pending</span>;
}
function App() {
    useLiveSuspenseQuery(inventory);
    const [id, setId] = useState<string>();
    return (
        <>
            <button onClick={() => void select(setId)}>Select row</button>
            {id !== undefined && (
                <Suspense key={id} fallback={<Pending />}>
                    <Detail id={id} />
                </Suspense>
            )}
        </>
    );
}
const root = createRoot(document.getElementById("root")!);
const app = (
    <OntologyProvider ontology={sdk}>
        <Suspense fallback={<span data-testid="root-pending">Pending inventory</span>}>
            <App />
        </Suspense>
    </OntologyProvider>
);
root.render(params.has("strict") ? <StrictMode>{app}</StrictMode> : app);
Reflect.set(window, "fixture", {
    records,
    active: () => handles.filter((handle) => handle.getSnapshot().status === "ready").length,
    close: async () => {
        await Promise.all(writes);
        root.unmount();
        releasePreload?.();
        await sdk.cleanup();
    },
});
