import { createOntologyReplica, Type, type OntologyIR } from "@party-stack/ontology";
import {
    objectExecutor,
    makeOntologyBackend,
    watchObjects,
    BackendError,
} from "@party-stack/ontology-backend";
import { eq, queryBuilder } from "@party-stack/ontology/query";
import { Effect, Stream, Queue } from "effect";
import {
    Component,
    StrictMode,
    Suspense,
    useDeferredValue,
    useState,
    useLayoutEffect,
    type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import {
    OntologyProvider,
    useLiveQuery,
    useLiveSuspenseQuery,
    useFragment,
    useListFragment,
    type FragmentRef,
    type ListFragmentRef,
} from "../src/index.js";
import type { SubsetWatchEvent } from "@party-stack/ontology-backend";

type Item = { id: string; group: string; label: string };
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
            properties: ["id", "group", "label"].map((name) => ({
                name,
                displayName: name,
                type: Type.string({}),
            })),
        },
    ],
};
const query = queryBuilder<{
    objectTypes: { Item: { primaryKey: "id"; properties: Item } };
    actionTypes: {};
    functions: {};
}>();
const search = (group: string) =>
    query
        .from({ item: "Item" })
        .where(({ item }) => eq(item.group, group))
        .select(({ item }) => ({ id: item.id }));
const loads: { group: string; aborted: boolean; resolve: (count: number) => void }[] = [];
let watches = 0;
const edits = new Set<Queue.Queue<SubsetWatchEvent, BackendError>>();
const backend = makeOntologyBackend({
    ir,
    name: "native-react",
    sourceId: "native-react",
    supportsIdempotency: true,
    applyAction: () => Effect.die("Unexpected action"),
    executeFunction: () => Effect.die("Unexpected function"),
    execute: objectExecutor((request) =>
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
            const start = request.page?.after ? 9 : 0;
            const id = (i: number) =>
                group.length === 1 ? group + i : group + String(i + start).padStart(2, "0");
            return {
                complete: true,
                rows: Array.from({ length: count }, (_, i) => ({
                    key: id(i),
                    value: { id: id(i), group, label: id(i) },
                })),
            };
        })
    ),
    watch: watchObjects((request) =>
        Effect.gen(function* () {
            const events = yield* Queue.unbounded<SubsetWatchEvent, BackendError>();
            const edit =
                request.where?.kind === "eq" &&
                request.where.value.right.kind === "literal" &&
                request.where.value.right.value.value === "a";
            yield* Effect.acquireRelease(
                Effect.sync(() => {
                    if (edit) edits.add(events);
                    watches++;
                }),
                () =>
                    Effect.sync(() => {
                        watches--;
                        edits.delete(events);
                    })
            );
            return Stream.fromQueue(events);
        })
    ),
});
const data = await createOntologyReplica({ ir, backend, demand: { idleRetentionMs: 0 } });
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
const label = query.fragment("Item", (item) => ({ label: item.label }));
const list = query
    .from({ item: "Item" })
    .where(({ item }) => eq(item.group, "a"))
    .select(({ item }) => ({
        id: item.id,
        card: label(item),
        children: query
            .from({ child: "Item" })
            .where(({ child }) => eq(child.group, item.id))
            .orderBy(({ child }) => child.id)
            .limit(5)
            .select(({ child }) => ({ id: child.id })),
    }));
const renders: Record<string, number> = {};
function useCount(name: string) {
    useLayoutEffect(() => {
        renders[name] = (renders[name] ?? 0) + 1;
    });
}
function Card({ id, card }: { id: string; card: FragmentRef<{ label: string }> }) {
    const { data } = useFragment(card);
    useCount(id);
    return <span data-testid={id}>{data.label}</span>;
}
function Children({ id, items }: { id: string; items: ListFragmentRef<{ id: string }> }) {
    const children = useListFragment(items, { pageSize: 20 });
    useCount("items-" + id);
    return (
        <button data-testid={"more-" + id} onClick={children.fetchNextPage}>
            {children.data.length + ":" + children.isFetchingNextPage}
        </button>
    );
}
function FragmentList() {
    const { data } = useLiveSuspenseQuery(list, { fragments: ["card", "children"] });
    useCount("list");
    return data.map((row) => (
        <div key={row.id}>
            <Card id={row.id} card={row.card} />
            <Children id={row.id} items={row.children} />
        </div>
    ));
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
                {params.has("fragments") ? (
                    <FragmentList />
                ) : (
                    <>
                        <Results group={group} />
                        <Results group={group} />
                    </>
                )}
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
    renders,
    rename: () => {
        for (const watch of edits)
            Queue.offerUnsafe(watch, {
                changes: [{ kind: "put", key: "a0", value: { id: "a0", group: "a", label: "edited" } }],
            });
    },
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
