import { createLiveOntology, o, type OntologyIR } from "@party-stack/ontology";
import { makeOntologyBackend, watchObjects, BackendError } from "@party-stack/ontology-backend";
import { eq, queryBuilder } from "@party-stack/ontology/query";
import { Effect, Stream } from "effect";
import { Component, StrictMode, Suspense, useDeferredValue, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { OntologyProvider, useLiveQuery, useLiveSuspenseQuery } from "../src/index.js";

type Item = { id: string; group: string };
const ir: OntologyIR = {
    types: [],
    functions: [],
    linkTypes: [],
    actionTypes: [],
    objectTypes: [
        {
            name: "Item",
            displayName: "Item",
            pluralDisplayName: "Items",
            primaryKey: "id",
            properties: ["id", "group"].map((name) => ({ name, displayName: name, type: o.string({}) })),
        },
    ],
};
const query = queryBuilder<{ objectTypes: { Item: Item }; actionTypes: {}; functions: {} }>();
const search = (group: string) =>
    query
        .from({ item: "Item" })
        .where(({ item }) => eq(item.group, group))
        .select(({ item }) => ({ id: item.id }));
const loads: { group: string; aborted: boolean; resolve: (count: number) => void }[] = [];
let watches = 0;
const backend = makeOntologyBackend({
    ir,
    name: "native-react",
    sourceId: "native-react",
    supportsIdempotency: true,
    applyAction: () => Effect.die("Unexpected action"),
    executeFunction: () => Effect.die("Unexpected function"),
    scan: (request) =>
        Effect.gen(function* () {
            const where = request.where;
            const group = String(
                where?.kind === "eq" && where.value.right.kind === "literal"
                    ? where.value.right.value.value
                    : "unexpected"
            );
            const count = yield* Effect.callback<number, BackendError>((resume) => {
                const load = {
                    group,
                    aborted: false,
                    resolve: (n: number) =>
                        resume(
                            n < 0
                                ? Effect.fail(
                                      new BackendError({
                                          operation: "scan",
                                          kind: "Forbidden",
                                          message: "No access",
                                          retryable: false,
                                      })
                                  )
                                : Effect.succeed(n)
                        ),
                };
                loads.push(load);
                return Effect.sync(() => {
                    load.aborted = true;
                });
            });
            return {
                complete: true,
                rows: Array.from({ length: count }, (_, i) => ({
                    key: group + i,
                    value: { id: group + i, group },
                })),
            };
        }),
    watch: watchObjects(() =>
        Effect.acquireRelease(
            Effect.sync(() => {
                watches++;
                return Stream.never;
            }),
            () =>
                Effect.sync(() => {
                    watches--;
                })
        )
    ),
});
const data = await createLiveOntology({ ir, backend, demand: { idleRetentionMs: 0 } });
const params = new URL(location.href).searchParams;
const initial = params.get("initial") ?? "a";
let type: (s: string) => void;
let show: (s: boolean) => void;
function Results({ group }: { group: string }) {
    const { data, completeness } = useLiveSuspenseQuery(search(group), { waitFor: "complete" });
    return <output data-testid="results">{group + ":" + data.length + ":" + completeness}</output>;
}
function Passive({ group }: { group: string }) {
    const result = useLiveQuery(search(group), { waitFor: "local" });
    return (
        <output data-testid="passive">
            {result.status === "ready"
                ? group + ":" + result.data.length + ":" + result.completeness
                : result.status}
        </output>
    );
}
class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() {
        return { failed: true };
    }
    render() {
        return this.state.failed ? <output data-testid="denied">Failed</output> : this.props.children;
    }
}
function App() {
    const [text, set] = useState(initial);
    const [display, toggle] = useState(true);
    type = set;
    show = toggle;
    const group = useDeferredValue(text);
    if (!display) return null;
    return params.has("passive") ? (
        <>
            <Passive group={group} />
            <Passive group={group} />
        </>
    ) : (
        <Boundary>
            <Suspense fallback={<output data-testid="pending">Pending</output>}>
                <Results group={group} />
                <Results group={group} />
            </Suspense>
        </Boundary>
    );
}
const root = createRoot(document.getElementById("root")!);
root.render(
    <StrictMode>
        <OntologyProvider ontology={data}>
            <App />
        </OntologyProvider>
    </StrictMode>
);
Reflect.set(window, "fixture", {
    state: () => ({ loads: loads.map(({ group, aborted }) => ({ group, aborted })), watches }),
    resolve: (group: string, n: number) =>
        [...loads]
            .reverse()
            .find((load) => load.group === group && !load.aborted)
            ?.resolve(n),
    type: (s: string) => type(s),
    show: (s: boolean) => show(s),
    unmount: () => root.unmount(),
    close: () => data.cleanup(),
});
