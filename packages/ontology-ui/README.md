# @party-stack/ontology-ui (prototype)

A narrow, declarative UI document format over a party-stack ontology. A document is data only:
a trusted host interprets it against a `LiveOntology` and renders it natively, through a
component catalog. The same document renders on the web (React DOM) and on iOS and Android
(React Native).

Documents never carry code. They read data with party-stack's **query IR**, compute values with
its **expression IR**, and change data by running the ontology's **actions**. Everything with
an effect (navigation, gestures, the replica, the outbox) belongs to the host.

> Status: a prototype. The format, names and catalog will change. See
> [What's left out](#whats-left-out).

## A screen

Screens are authored with a typed builder that compiles to a JSON document. Queries are typed
against the ontology (`queryBuilder<Ontology>()`), and the view is built from catalog helpers.

```ts
const ui = uiBuilder<TrackerOntology, LocalOntology>();

export const issues = ui.screen("issues", {
    title: "Issues",
    state: { status: t.enum(["open", "done"]).withDefault("open") },
    data: ({ state, query }) => ({
        issues: query
            .from({ issue: "Issue" })
            .where(({ issue }) => eq(issue.status, state.status))
            .orderBy(({ issue }) => issue.updatedAt, "desc")
            .limit(50)
            .select(({ issue }) => ({
                issueId: issue.issueId,
                title: issue.title,
                assignee: query
                    .from({ person: related(issue, "assignee") })
                    .select(({ person }) => ({ name: person.name }))
                    .first(),
            })),
        total: query.from({ issue: "Issue" }).aggregate(() => ({ count: count() })),
    }),
    view: ({ data, state }) =>
        stack([
            segmented({
                bind: bind(state.status),
                options: [
                    { value: "open", label: "Open" },
                    { value: "done", label: "Done" },
                ],
            }),
            text(template(data.total.count, " issues"), { variant: "caption" }),
            list(data.issues, { key: "issueId", pageSize: 50 }, (row) =>
                listItem({
                    title: row.title,
                    subtitle: row.assignee.name,
                    press: navigate(
                        "issue",
                        { issueId: row.issueId },
                        { transition: { name: "issue", key: row.issueId } }
                    ),
                    swipe: {
                        trailing: [
                            swipeAction(
                                "Close",
                                runAction("setIssueStatus", { issue: row.issueId, status: "done", at: now() })
                            ),
                        ],
                    },
                })
            ),
        ]),
});
```

State cells are typed input references, so `state.status` works both inside queries and in the
view. Builders run once, at definition time; the result is a plain document.

## Components (fragments)

A component declares the data it reads next to the view that renders it, like a GraphQL
fragment. Parents spread its fields into their own queries and render it per row:

```ts
const issueRow = ui.component("issueRow", {
    on: "Issue",
    select: (issue, query) => ({
        issueId: issue.issueId,
        title: issue.title,
        assignee: query.from({ person: related(issue, "assignee") }).select(({ person }) => ({ name: person.name })).first(),
    }),
    view: (issue) => listItem({ title: issue.title, subtitle: issue.assignee.name, press: navigate("issue", { issueId: issue.issueId }) }),
});

// In any screen that lists issues:
issues: query.from({ issue: "Issue" }).where(…).limit(50).select(({ issue }) => ({ ...issueRow.fields(issue) })),
view: ({ data }) => list(data.issues, { key: "issueId" }, (row) => issueRow.render(row)),
```

The fragment is flattened into the parent's query when the document is built, so a screen still
runs one query per root, and demand analysis still sees everything statically. A screen
document carries the components it renders under `components`, each with its object type, its
selection over its own `binding`, the `fields` it selects and its own element tree. A
`{ type: "component", props: { component, row } }` element renders it, and the host gives the
component's view only the fragment's fields (masking): not the parent's other fields, the
screen's data or its state.

## The document

```jsonc
{
    "format": "party-stack.ui/0",
    "compatibilityDate": "2026-12-01",
    "id": "issues",
    "title": "Issues",
    "params": [],                                   // FieldDefs supplied by navigation
    "state": [{ "name": "status", "type": { "kind": "string", … }, "default": { "kind": "literal", … } }],
    "data": {                                       // a QueryDocument: named root queries
        "inputs": [{ "name": "status", … }],        // params and state are the queries' inputs
        "select": [{ "kind": "sub", "value": { "name": "issues", "query": { "from": …, "where": …, "page": { "limit": 50 }, "select": … }, "cardinality": "many" } }]
    },
    "view": {                                       // a flat, ID-keyed element tree
        "root": "root",
        "elements": {
            "root": { "type": "stack", "children": ["root.0", "root.1", "root.2"] },
            "root.0": { "type": "segmented", "props": { "bind": { "$bind": "status" }, "options": […] } },
            "root.2": {
                "type": "list",
                "props": {
                    "items": { "$expr": { "kind": "localReference", "value": { "name": "issues" } } },
                    "as": "~row1", "key": "issueId", "query": "issues",
                    "row": { "$elements": ["root.2.row"] }
                }
            },
            "root.2.row": {
                "type": "listItem",
                "props": {
                    "title": { "$expr": { "kind": "getAt", "value": { "source": { "kind": "localReference", "value": { "name": "~row1" } }, "path": ["title"] } } },
                    "press": { "$commands": [{ "kind": "navigate", "screen": "issue", "params": { "issueId": … } }] }
                }
            }
        }
    }
}
```

A prop is plain JSON, or one tagged value:

| Form                      | Meaning                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `{ "$expr": Expression }` | An expression IR value, evaluated in the element's scope.                                                             |
| `{ "$bind": "cell" }`     | A two-way binding to a state cell. The host owns the value while it is edited.                                        |
| `{ "$commands": [...] }`  | What an event does: `navigate`, `back`, `setState`, `runAction`, `openSheet`, `closeSheet`, `submitForm`, `loadMore`. |
| `{ "$elements": [...] }`  | A slot: element IDs rendered there (a list row template, swipe actions, a header).                                    |

An element may also carry `visible` (an expression) and `fallback` (an element rendered when the
host's catalog lacks its type).

### Scope

- **Inputs**: params and state, by name (`inputReference`).
- **Locals**: the screen's data results by query name, and each enclosing list's row binding
  (`localReference`).
- **Context** and **now**: the host's session context, and its clock. A deterministic host
  supplies the scenario's clock.

Views get the row-level part of the expression IR: references, `struct`, `map`, `case` and the
scalar operators. Reads of other objects (`related`, `lookup`, `exists`) and aggregates belong in
`data`, where the host can see and plan them.

### State

- **View state** is typed cells on the screen instance.
- **Durable local state** is not a special kind of state: it is objects in a _local ontology_,
  read with the same queries (`source.ontology: "local"`) and written with the same actions
  (`runAction(..., { ontology: "local" })`). The demo keeps favorites this way.

### Writes

Buttons, swipe actions and forms run ontology actions. `actionForm` is an action's parameter
form: fields edit parameters, `parameters` fixes the rest, and submitting runs the action
through the LiveOntology (so the replica's optimistic writes and outbox apply), then the form's
`after` commands.

## Loading and failure

A `boundary` element is Suspense and an error boundary in one. It waits on the root queries its
subtree reads: while one has no data yet it shows its `loading` branch, and when one fails it
shows the `catch` branch for the failure's kind (or `default`), with `error` (`{ kind, message }`)
in scope. What it doesn't catch, and loads it has no `loading` for, go to the enclosing boundary;
the screen is the outermost, with its catalog's `Loading` and `ErrorView`. A screen never renders
missing data as if it were empty.

```ts
issue: required(query.from({ issue: "Issue" }).where(…).select(…).first()),
…
boundary([scroll([…, boundary([comments], { loading: text("Loading comments…") })])], {
    catch: { NotFound: empty("This issue was deleted") },
})
```

`required(query)` marks a single-row root whose row must exist: when it finds none, the view
raises `NotFound`. Other single-row roots (a favorite, an optional link) may be `undefined`.
Every read can also fail with `Unauthenticated`, `Forbidden`, `Unavailable` or `RateLimited`.

`analyzeBoundaries(screen)` works this out statically: which roots each boundary waits on, what
they can raise, what each boundary catches, and what reaches the screen. A host, a reviewer or an
agent writing documents can check that a screen handles what its queries can do.

## Demand

`analyzeDemand(document, ontologies)` computes, from the document alone, what a screen reads and
can do: object types, the properties and links its queries read, each root query's shape and
page, the actions it can run and the screens it can open. Hosts can prefetch, pin offline data,
ask for consent, estimate cost on large ontologies and check that a scenario covers a screen,
before rendering anything.

## Hosts and catalogs

`@party-stack/ontology-ui-react` interprets documents in React. Its host keeps a screen's
queries live with `LiveOntology.liveQuery`, one document per ontology the screen reads, and
reads them with `@party-stack/ontology-react`'s `useLiveQueryState`. While new inputs load (a
search, a filter), a screen keeps showing its previous results. The views are ordinary child
views of the replica a worker holds, as on mobile: memory replicas that ask the worker's replica
for a plan of what a screen reads (one request per screen and ontology): they sync the rows of
roots that read few rows into their own store, as the worker's replica keeps them current, and
evaluate those roots locally; roots that read many rows (the dashboard's aggregates) arrive as
values. A root
whose rows are already local (the issue a list just showed) renders at once, while the rest of
the screen waits in its boundary; a press on a row that opens a screen starts that screen's
queries before the screen opens. The web demo's worker is
a web `Worker`; the Expo demo's is an `@party-stack/expo-worker` Hermes runtime. It runs commands, owns navigation and form drafts, and renders each element with the catalog's
component for its type. It ships three catalogs over the same vocabulary:

- `@party-stack/ontology-ui-react/dom`: a sidebar shell, virtualized lists that raise their query's
  page as they scroll, hover and touch swipe actions, side sheets, and view transitions keyed by
  object identity.
- `@party-stack/ontology-ui-react/swiftui` (iOS): SwiftUI through `@expo/ui`. Tabs are a
  `TabView` (Liquid Glass on iOS 26); each tab is a `NavigationStack` whose `path` is the host's
  navigation stack, so pushes and swipe-back are native. Screens are inset-grouped `List`s, rows
  get native swipe actions, buttons use the glass styles, charts are Swift Charts, sheets are
  `Form`s and empty states are `ContentUnavailableView`s. It needs a development build: Expo
  Go's copy of `@expo/ui` lags the npm package.
- `@party-stack/ontology-ui-react/native`: React Native views (Android, or anywhere SwiftUI isn't
  available): bottom tabs, FlatLists that page their query, gesture-handler swipe rows, page
  sheets and layout animations.

The same documents render through all three. A catalog only decides how an element looks and
feels on its platform; it never changes what a screen reads or does.

The standard catalog's element types are `stack`, `grid`, `scroll`, `section`, `card`, `text`,
`badge`, `avatar`, `stat`, `progress`, `barChart`, `list`, `listItem`, `swipeAction`, `button`,
`textInput`, `segmented`, `toggle`, `sheet`, `actionForm`, `textField`, `choiceField`, `hero`,
`empty` and `island` (a sandboxed web app with its own LiveOntology port; a stub here).

## Scenarios

`./scenario` opens a deterministic world: ontology definitions, their objects and a clock, with
actions running their declared logic. `scenarioServer` is what a worker holds: an owned backend
per ontology, standing in for the remote source, behind a replica route. `openScenarioViews`
opens the app's child views of it through any client (a worker's, or a local one), and
`openScenario` does both in process. `@party-stack/ontology-ui-demo` generates a project tracker scenario from a seed
(thousands of issues and comments) and builds the whole app from documents.

## What's left out

These are the prototype's shortcuts:

- No schema validation of untrusted documents: `validateScreen` checks structure, not types.
- The replica evaluates a live query over its own state and re-runs it after a relevant change;
  it isn't maintained incrementally, and the subsets it syncs are still discovered a level per
  pass, as the backend layering spec's `execute` with coverage would replace. `exists`, lookups in expressions, time buckets, `count(distinct)`,
  percentiles, cursor pages, `selectCase` and `now()` fail with `UnsupportedQueryError`.
  Grouping by a linked object's property, and ordering by a nested aggregate, need an IR or
  compiler change.
- A change of input makes a new live query for the screen's document on that ontology; returning
  to earlier inputs within a few seconds reuses its results. Boundaries wait per ontology
  document, not per root, since each ontology's roots load as one request.
- Views have no formatting functions. `template()` concatenates any values, and `text` takes a
  host-side `format` (`date`, `datetime`). Numbers, plurals and relative times are open.
- Native shared-element transitions are not implemented. The React Native catalog animates
  layout; the SwiftUI catalog uses the navigation stack's own push. SwiftUI bar charts aren't
  tappable, so their bars' `press` commands only work on the web and React Native.
- Islands render a placeholder.
- Timestamps in the demo are ISO strings, and actions take the time as a parameter, so the
  scenario clock decides it.
