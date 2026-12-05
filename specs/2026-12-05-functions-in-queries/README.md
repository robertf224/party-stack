# Functions in queries

Status: draft for discussion. Nothing here is implemented. It assumes functions are called
`functions` (the rename in progress separately) and builds on the query language and the
`execute` and `watch` design in [backend layering](../2026-12-04-backend-layering/README.md).

## Why

Today an app calls a function with `ontology.functions.name(parameters)` and gets a value back.
To filter, join or aggregate that value, it calls again or works in the client. Calling functions
inside the query IR lets the server combine them with the rest of a query in one round trip.

## Three kinds of function

They differ in what their result depends on, which decides where they can run and how a live
query stays fresh.

| Kind                     | Example                             | Runs                                        | Live queries                                      |
| ------------------------ | ----------------------------------- | ------------------------------------------- | ------------------------------------------------- |
| Pure, registered locally | `slug(title)`                       | In the executor, per row                    | Maintained incrementally; cached by its arguments |
| Owned                    | A server function over the ontology | On the owned backend, through a transaction | Rerun when a subset it read changes               |
| Remote                   | A Foundry or Salesforce function    | On the provider                             | Rerun on declared types' changes, or polled       |

- **Pure functions** are like TanStack DB's `fn.where` and `fn.select`, but registered by name,
  because queries cross workers and the network as IR. A backend can't run them, so the planner
  keeps them above the fragment it sends.
- **Owned functions** already read through a transaction (`handler(tx, parameters)`). Like
  Convex, the server can record the subsets a call reads, and rerun it when a change batch
  touches one of them. They need no declarations.
- **Remote functions** read what they like inside the provider. They either declare the object
  types they read, so a change to one invalidates the call, or are polled.

## In the IR

- **An expression:** `call { function, arguments }`. Its value is the function's return type.
- **A source:** `from: { function, arguments }`, for functions that return objects. The rows are
  entities when the function returns object references, so they can be synced and covered.

In the typed builder:

```ts
from({ task: "Task" }).where(({ task }) => eq(call("slug", { title: task.title }), "abc"));
from({ hit: call("searchTasks", { text: input("text", o.string({})) }) }).select(({ hit }) => ({ id: hit.id }));
```

`ontology.functions.name(parameters)` stays, as a query with a single function source.

## Registration

```ts
// Pure: in the app or worker that evaluates queries.
createLiveOntology({ functions: { slug: ({ title }: { title: string }) => … } });

// Owned: on the server, with reads recorded.
makeOwnedBackend({ functions: { overdueCount: (tx, { projectId }) => … } });

// Remote: from the provider's definition, with optional freshness in the adapter's options.
makeFoundryBackend({ …, functions: { searchTasks: { reads: ["Task"] } } });
```

## Risks

- **Per-row calls.** A remote function in `select` or `where` is one request per row. Allow
  calls whose arguments don't read the row, and function sources, first. Per-row calls need
  batching (one request with many argument sets) before they're allowed.
- **Authorization.** A call runs as the caller, inside the query's policy view, like the
  function's own endpoint does today.
- **Determinism.** Pure functions must be deterministic. Caching by arguments and maintaining
  results incrementally both assume it.

## Open questions

- Should a pure function declare its argument and return types in the ontology, or only in code?
- Can a remote function's declared reads be checked, or are they trusted?
- Do owned functions' recorded reads need a cap, for functions that scan many subsets?
