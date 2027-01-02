/// <reference types="vite/client" />
import { createOntologyReplica, Type, type OntologyIR } from "@party-stack/ontology";
import { objectResult, coverageSelection, readObjects } from "@party-stack/ontology-backend";
import { compileObjectSubset } from "@party-stack/ontology-backend/subset";
import { ownedFixture } from "@party-stack/ontology-backend/testing";
import { OntologyDevtoolsPanel } from "@party-stack/ontology-devtools";
import { useLiveQuery, useFragment, type FragmentRef } from "@party-stack/ontology-react";
import * as Memory from "@party-stack/ontology-storage/memory/tables";
import { eq, queryBuilder, type FragmentData } from "@party-stack/ontology/query";
import { MemoryRuntime, Platform } from "@party-stack/runtime";
import { createTraceCapture } from "@party-stack/runtime/tracing";
import { Effect, Exit, Scope, Tracer } from "effect";
import { StrictMode, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";

const ir: OntologyIR = {
    types: [],
    actionTypes: [{ name: "seed", displayName: "Seed", parameters: [] }],
    linkTypes: [],
    functions: [],
    objectTypes: [
        {
            name: "Note",
            displayName: "Note",
            pluralDisplayName: "Notes",
            primaryKey: "id",
            properties: [
                { name: "id", displayName: "ID", type: Type.string({}) },
                { name: "image", displayName: "Image", type: Type.optional({ type: Type.attachment({}) }) },
            ],
        },
    ],
};
type Definition = {
    objectTypes: { Note: { primaryKey: "id"; properties: { id: string } } };
    actionTypes: {};
    functions: {};
};
const backendScope = Effect.runSync(Scope.make());
const backend = await Effect.runPromise(
    ownedFixture({
        namespace: "fixture",
        ir,
        tables: await Effect.runPromise(Memory.make()),
        mutators: {
            seed: (tx) =>
                tx
                    .put("Note", { id: "one", image: { id: "preview" } })
                    .pipe(Effect.andThen(tx.put("Note", { id: "two" }))),
        },
    }).pipe(Scope.provide(backendScope))
);
const previewSvg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#5a67d8"/></svg>';
await Effect.runPromise(
    backend.attachments!.stage!(
        { id: "preview" },
        new File([previewSvg], "Preview image", { type: "image/svg+xml" })
    )
);
await Effect.runPromise(backend.applyAction({ id: "seed", name: "seed", parameters: {} }));
let loads = 0;
const fixtureTraces = createTraceCapture();
const ontology = await createOntologyReplica<Definition>({
    id: "attribution-fixture",
    ir,
    platform: Platform.layer(MemoryRuntime.layer),
    backend: Effect.succeed({
        ...backend,
        // This fixture specifically exercises finite-load pushdown diagnostics.
        liveQuery: undefined,

        execute: (requestDocument, requestSettings) => {
            if (requestSettings?.coverage)
                return coverageSelection(requestDocument, requestSettings).pipe(
                    Effect.flatMap((request) => {
                        return Effect.flatMap(compileObjectSubset(ir, request), (query) =>
                            Effect.suspend(() => {
                                loads++;
                                return readObjects(backend, request).pipe(
                                    Effect.map((snapshot) => ({
                                        ...snapshot,
                                        pushdown: {
                                            source: "Fixture storage",
                                            predicates: query.query?.where
                                                ? [{ path: [], execution: "source" as const }]
                                                : [],
                                            sorting: "none" as const,
                                            pagination: "none" as const,
                                            rechecksFilter: false,
                                            native: {
                                                language: "json",
                                                text: JSON.stringify(query.query ?? {}, null, 2),
                                            },
                                        },
                                    }))
                                );
                            })
                        );
                    }),
                    Effect.map((snapshot) => objectResult(snapshot))
                );
            return backend.execute(requestDocument, requestSettings);
        },
    }),
});

import.meta.hot?.dispose(async () => {
    await ontology.cleanup();
    await Effect.runPromise(Scope.close(backendScope, Exit.void));
});

await Effect.runPromise(ontology.replica.syncOnce);
let loadPreview!: () => void;
const previewReady = new Promise<void>((resolve) => {
    loadPreview = resolve;
});
const inspectedOntology = {
    ...ontology,
    traces: fixtureTraces,
    diagnostics: { ...ontology.diagnostics!, traces: fixtureTraces },
    attachments: {
        ...ontology.attachments,
        metadata: (async (attachment: { id: string }) => {
            await previewReady;
            return { ...(await ontology.attachments.metadata(attachment)), name: "Preview image" };
        }) as typeof ontology.attachments.metadata,
    },
};

async function recordTraceFixtures() {
    const run = <A, E>(effect: Effect.Effect<A, E>) =>
        Effect.runPromise(effect.pipe(Effect.provideService(Tracer.Tracer, fixtureTraces.tracer)));
    for (const name of ["Demand", "Traces"])
        await run(
            Effect.exit(
                Effect.gen(function* () {
                    const span = yield* Effect.currentSpan;
                    span.event("replica.subscribed", BigInt(Date.now()) * 1_000_000n, { diagnostic: true });
                    yield* Effect.interrupt;
                }).pipe(Effect.withSpan(name, { attributes: { activity: "subscription" } }))
            )
        );
    await run(Effect.exit(Effect.interrupt.pipe(Effect.withSpan("Fixture.cancelled"))));
    await run(
        Effect.exit(
            Effect.fail(new Error("Fixture connection refused")).pipe(Effect.withSpan("Fixture.failure"))
        )
    );
}

const query = queryBuilder<Definition>();
const notes = query.from({ note: "Note" });
const card = query.fragment("Note", (row) => ({ label: row.id }));
function Preview({ note }: { note: FragmentRef<FragmentData<typeof card>> }) {
    const { data } = useFragment(note);
    return <span data-testid={"preview-" + data.label}>{data.label}</span>;
}
const pooledNotes = notes.select(({ note }) => ({ id: note.id, preview: card(note) }));
function NoteList({ id, instance }: { id: string; instance: string }) {
    const result = useLiveQuery(
        ontology.liveQuery(
            notes.where(({ note }) => eq(note.id, id)).select(({ note }) => ({ id: note.id, title: note.id }))
        )
    );
    if (result.status === "error") throw result.error;
    const data = result.status === "ready" ? result.data : [];
    return (
        <>
            <section
                data-testid={instance}
                style={{ minHeight: 90, padding: 20, background: "#edf4ff", margin: 20 }}
            >
                <h2>
                    {instance}: {id}
                </h2>
                <p>{data.length} notes</p>
            </section>
            {createPortal(
                <aside data-testid={`${instance}-portal`} style={{ margin: 20 }}>
                    Portal for {instance}
                </aside>,
                document.body
            )}
        </>
    );
}
function PooledList({ id, instance, preview }: { id: string; instance: string; preview: boolean }) {
    const result = useLiveQuery(ontology.liveQuery(pooledNotes, { fragments: ["preview"] }));
    if (result.status === "error") throw result.error;
    const data = result.status === "ready" ? result.data.filter((note) => note.id === id) : [];
    return (
        <section data-testid={instance} style={{ minHeight: 90, padding: 20, margin: 20 }}>
            Pooled: {id}, {data.length} notes
            {preview && data.map((row) => <Preview key={row.id} note={row.preview} />)}
        </section>
    );
}
function Fixture() {
    const [theme, setTheme] = useState<"dark" | "light">("dark");
    const [previews, setPreviews] = useState(false);
    const [pooled, setPooled] = useState(false);
    const [second, showSecond] = useState(true);
    const [id, setId] = useState("one");
    const [count, setCount] = useState(loads);
    useEffect(() => {
        const timer = setInterval(() => setCount(loads), 50);
        return () => clearInterval(timer);
    }, []);
    return (
        <>
            <header style={{ position: "fixed", top: 0, background: "white", zIndex: 2 }}>
                <button onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
                    Use {theme === "dark" ? "light" : "dark"} theme
                </button>
                <button onClick={() => setPooled(true)}>Use pooled</button>
                {pooled && <button onClick={() => setPreviews(!previews)}>Toggle previews</button>}
                <button onClick={loadPreview}>Load attachment preview</button>
                <button onClick={() => void recordTraceFixtures()}>Record trace fixtures</button>
                <button onClick={() => showSecond(false)}>Hide second</button>
                <button onClick={() => setId("two")}>Switch first</button>
                <output aria-label="Backend loads">{count}</output>
            </header>
            <div style={{ paddingTop: 1000, paddingBottom: 500 }}>
                {pooled ? (
                    <>
                        <PooledList preview={previews} id="one" instance="pooled-first" />
                        <PooledList preview={previews} id="two" instance="pooled-second" />
                    </>
                ) : (
                    <>
                        <NoteList id={id} instance="first" />
                        {second && <NoteList id="one" instance="second" />}
                        <NoteList id="two" instance="other" />
                    </>
                )}
            </div>
            <div
                data-testid="devtools-shell"
                style={{ position: "fixed", bottom: 0, left: 0, width: "100%", height: 330, zIndex: 3 }}
            >
                <OntologyDevtoolsPanel ontology={inspectedOntology} theme={theme} />
            </div>
        </>
    );
}
createRoot(document.getElementById("root")!).render(
    <StrictMode>
        <Fixture />
    </StrictMode>
);
