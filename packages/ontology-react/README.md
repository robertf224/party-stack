# React ontologies

Let the provider open and close a view or supply an existing one. Components can
pass typed queries directly to the hooks.

```tsx
import { OntologyProvider } from "@party-stack/ontology-react";
import { httpClient } from "@party-stack/ontology/http";
import { webRuntime } from "@party-stack/web-runtime";
import { Suspense } from "react";

const options = {
    client: httpClient("/api/ontology/rpc"),
    runtime: webRuntime({ storage: "memory" }),
};

<Suspense fallback={<p>Opening…</p>}>
    <OntologyProvider {...options}>
        <Issues />
    </OntologyProvider>
</Suspense>;
```

Construction inputs are lazy. Keep object-valued props stable between renders. The provider
acquires after mounting, suspends through your parent boundary while opening, and
closes the view when options change or it unmounts. Startup failures reach the
nearest error boundary. No browser resources open during server rendering.

For a view acquired elsewhere:

```tsx
import { OntologyProvider, useLiveSuspenseQuery } from "@party-stack/ontology-react";
import { eq } from "@party-stack/ontology/query";
import { query } from "./ontology/generated/query";

function Issues() {
    const { data } = useLiveSuspenseQuery(
        query.from({ issue: "Issue" }).where(({ issue }) => eq(issue.status, "Open")),
        { waitFor: "complete" }
    );
    return (
        <ul>
            {data.map((issue) => (
                <li key={issue.id}>{issue.title}</li>
            ))}
        </ul>
    );
}

<Suspense fallback={<p>Loading issues…</p>}>
    <OntologyProvider ontology={ontology}>
        <Issues />
    </OntologyProvider>
</Suspense>;
```

The provider borrows an existing view. Its owner calls `ontology.cleanup()`.

## Read a query

`useLiveQuery(query, options)` returns a snapshot with `status` set to
`"loading"`, `"ready"` or `"error"`. A ready result has `data` and
`completeness`. `useLiveSuspenseQuery(query, options)` returns the same ready
snapshot. It suspends until the first answer and throws errors to the nearest
error boundary. Both hooks also take an existing live query handle. For example,
`useLiveQuery(view.liveQuery(tasks))` works without a provider. A Suspense
read needs a provider to own demand before the component commits.

Use `readFrom: "replica"` to acquire missing rows and show predictions.
Use `"local"` to read only resident rows. Use `"committed"` to ask the
source directly. Grouped queries default to committed, other queries to replica.
`waitFor` chooses the first acceptable answer. `"local"` can be empty
while loading. `"prefix"` waits for a proven start or a complete result.
When `completeness === "prefix"`, only `data.slice(0, prefixLength)` is
proven. `"complete"` waits for the requested window, including a confirmed
empty page. After the first answer a weaker proof updates the snapshot without
hiding the UI. An upstream coverage proof can still represent cached data.

The same active query shares one subscription within a view. Changing inputs
or read settings opens a distinct view of the query. Growing an ordered limit
can reuse the earlier prefix. For a search that should keep old results on
screen, pass React's `useDeferredValue` result into the query. A pending
transition is released when superseded. Closing the provider also releases
reads that suspended before committing. An unclaimed first render expires
after a minute, or five seconds after an answer arrives. A still-mounted
reader can retry. Server rendering uses an already available snapshot or
the Suspense fallback and starts no demand.

## Select an ontology from a server

Supply one shared client for the server, then select a target by name. Names can
be static aliases such as `connect`, or application-defined keys that include a
saved connection ID.

```tsx
import { OntologyProvider, OntologyEnvironmentProvider } from "@party-stack/ontology-react";
import { workerClient } from "@party-stack/ontology/worker";
import { webRuntime } from "@party-stack/web-runtime";

const client = workerClient(
    () =>
        new SharedWorker(new URL("./ontology.worker.ts", import.meta.url), {
            type: "module",
            name: "app",
        })
);
const options = { runtime: webRuntime({ storage: "memory" }) };

<OntologyEnvironmentProvider client={client} {...options}>
    <Suspense fallback={<p>Opening…</p>}>
        <OntologyProvider ontology={selectedOntology}>
            <Issues />
        </OntologyProvider>
    </Suspense>
</OntologyEnvironmentProvider>;
```

A named `OntologyProvider` can override defaults with direct props, such as
`label="Issues"` or `demand={issueDemand}`. Nested groups such as `cache` and
`writes` are replaced as a group. Keep object-valued inputs stable between renders.

Changing the selected name closes the previous tab view. The server owns its
persistent replicas independently. For HTTP, use
`httpClient("/api/ontology/rpc")` instead. The environment opens the client once
and closes it on unmount; selected views borrow its transport.

Use `useOntology<AppOntology>()` for actions, attachments and offline pins.
Authentication uses ordinary actions on the `connect` ontology.

## Authentication

`AuthenticationProvider` specializes the ordinary ontology provider for Connect. It owns
its query view and the Promise command client, borrowing the environment's shared
transport and runtime. Acquisition suspends; unmount closes both resources.

```tsx
import { AuthenticationProvider, useAuthentication } from "@party-stack/ontology-react/authentication";

<OntologyEnvironmentProvider client={client} {...options}>
    <Suspense fallback={<p>Loading accounts…</p>}>
        <AuthenticationProvider>
            <AccountSwitcher />
        </AuthenticationProvider>
    </Suspense>
</OntologyEnvironmentProvider>;

function SignInButton() {
    const authentication = useAuthentication();
    async function signIn() {
        await authentication
            .oauth({ applicationId: "app", redirectUrl })
            .signIn({ browserPresentation: "popup" });
    }
    return <button onClick={signIn}>Sign in</button>;
}
```

`authenticationObjects`, exported from `@party-stack/ontology/authentication`,
contains typed collection descriptors for `OAuthConnection`, `ApiKeyConnection`,
`ExternalSessionConnection`, and service/application configuration. Use them with
`useLiveSuspenseQuery` inside `AuthenticationProvider` to build a reactive profile
switcher. Selection belongs to the app; commands come from `useAuthentication()`.
`signOut(account)` retains an inactive account; `forget(account)` removes its saved
row. Both accept `{ kind: "oauth" | "api-key" | "external-session", id }`, also
returned by sign-in and one-shot inventory commands. Application replicas and
queued actions remain until explicitly removed.
The descriptors resolve against this view. Authentication commands run
directly against Connect's ordinary backend actions; they never enter the local
replica outbox. Sign-in starts from the event handler, not provider construction.

## Component fragments and files

Declare a reusable projection with the generated query builder. By default the
parent receives the selected values. To let a child subscribe to its own
field, list the field in `fragments` on a local or pull-through entity query.

```tsx
import {
    useLiveSuspenseQuery,
    useFragment,
    useListFragment,
    type FragmentRef,
    type ListFragmentRef,
} from "@party-stack/ontology-react";
import { related, type FragmentData } from "@party-stack/ontology/query";
import { query } from "./ontology/generated/query";

const card = query.fragment("Project", (project) => ({ title: project.title }));
const projects = query.from({ project: "Project" }).select(({ project }) => ({
    id: project.id,
    preview: card(project),
    tasks: query
        .from({ task: related(project, "tasks") })
        .orderBy(({ task }) => task.title)
        .limit(5)
        .select(({ task }) => ({ id: task.id, title: task.title })),
}));

function Projects() {
    const { data } = useLiveSuspenseQuery(projects, { fragments: ["preview", "tasks"] });
    return data.map((row) => (
        <section key={row.id}>
            <Preview value={row.preview} />
            <Tasks items={row.tasks} />
        </section>
    ));
}

function Preview({ value }: { value: FragmentRef<FragmentData<typeof card>> }) {
    const { data } = useFragment(value);
    return <h2>{data.title}</h2>;
}

function Tasks({ items }: { items: ListFragmentRef<{ id: string; title: string }> }) {
    const page = useListFragment(items, { pageSize: 20 });
    return (
        <>
            {page.data.map((task) => (
                <p key={task.id}>{task.title}</p>
            ))}
            {page.hasNextPage && (
                <button disabled={page.isFetchingNextPage} onClick={page.fetchNextPage}>
                    More
                </button>
            )}
        </>
    );
}
```

A title edit updates its preview. The parent wakes on a change to the order,
membership, unmasked data or coverage. Keep the parent mounted while reading
its references. Removing a row ends updates to its old references.

The first five tasks come from the parent. Clicking More opens the same
selection at limit 25 for that project alone. React keeps the existing page
visible during the transition. The page size defaults to the original limit.
A full window enables another request, which can return the same rows at the
end of the list. Growth requires a direct equality with the parent's primary
key, as produced by a to-many relationship. The replica can reuse a verified
prefix and fetch just its missing suffix.

For existing TanStack DB applications, import the optional adapter from
`@party-stack/ontology/tanstack` and the legacy fragment helpers from
`@party-stack/db-fragments` and `@party-stack/db-fragments/react`. Provide
TanStack's `DbProvider` explicitly in that application.

```tsx
import { useAttachmentMetadata, useAttachmentUrl } from "@party-stack/ontology-react";
import { Suspense } from "react";
import type { attachment } from "@party-stack/ontology/values";

function AttachmentImage({ file }: { file: attachment }) {
    const url = useAttachmentUrl(file);
    const metadata = useAttachmentMetadata(file, { select: ["name", "size"] });
    return <img src={url} alt={metadata?.name ?? "Attachment"} />;
}

<Suspense fallback={<span>Loading image…</span>}>
    <AttachmentImage file={file} />
</Suspense>;
```

Both attachment hooks suspend initially and throw failures to the nearest error
boundary. They accept `enabled: false`, returning an undefined value without
starting a read. Matching requests share stable Promises within the provider.
Settled reads are collected after five inactive minutes, revoking their object
URLs. Pending reads remain owned by the provider even without a committed reader.
Closing the provider aborts pending reads and revokes all its cached URLs. This
request lifetime is separate from the replica's stored attachment bytes.

Read named offline pins with
`useLiveSuspenseQuery(ontology.pins(downloadFolder).entries)`. Call
`.set(inputs)` or `.remove(inputs)` on the same pin handle to change them.

Attachment hooks return the URL or selected metadata directly. Loading suspends and
failures reach the error boundary; disabled or absent attachments return `undefined`.
