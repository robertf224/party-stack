# Model generation

Status: v0 implemented. One request and one response: text and image input, text or typed output.
It is scoped to what Streamline needs to fill a form from photos of a paper copy. Streaming and
tool calls are [next](#next).

## Why

Apps that call a language model talk to the provider directly. Streamline's mobile app fills a
form from photos of a paper copy, and to do it:

- builds a Foundry SDK client in the UI from the Foundry URL, ontology and access token;
- executes the model's vision function through Foundry's Functions API;
- writes Foundry's message format itself, with base64 images;
- can't cancel the call, so it stops waiting and discards the result instead;
- parses JSON out of the completion and re-implements type, enum and regex checks on it.

None of that works against an owned or local backend, none of it is covered by a policy, and the
image bytes are encoded and sent from the UI.

This adds generation to the ontology the way [aggregations](../2026-12-04-aggregations/README.md)
were added:

| Layer            | Aggregations                                | Generation                                        |
| ---------------- | ------------------------------------------- | ------------------------------------------------- |
| Grammar          | `groupBy`, aggregate expressions            | `GenerateRequest`, with output typed by `TypeDef` |
| Definitions      | object types                                | `models` in the IR, `Model` in the meta ontology  |
| Backend contract | `aggregateSubset?`; `NotImplemented` if not | `generate?`; `NotImplemented` if not              |
| Foundry          | `foundryAggregate.ts`                       | `foundryGenerate.ts`                              |
| Owned            | `evaluateGrouped`                           | registered model handlers                         |
| App API          | `LiveOntology.query(q, { inputs, signal })` | `LiveOntology.generate(request, { signal })`      |
| Across workers   | child replica forwards over `Query`         | child replica forwards over `Generate`            |

Generation stays out of the query IR. Its results aren't deterministic and each call costs money,
while [functions in queries](../2026-12-05-functions-in-queries/README.md) relies on caching
calls by their arguments and maintaining them incrementally. `generate` sits next to `query`, not
inside it.

## Models in the IR (`ontology-spec`)

`OntologyIR` gains an optional `models: ModelDef[]`. Omitted means none, so existing definitions
and their contract hashes don't change.

```ts
type ModelDef = {
    /** The provider's stable identifier. Defaults to the name. */
    id?: string;
    /** The model's programmatic name. */
    name: string;
    displayName: string;
    /** Media types accepted as attachment parts. Omitted or empty: text only. */
    inputMediaTypes?: ImageMediaType[];
    description?: string;
    deprecated?: Deprecation;
};
```

- `ModelDef` joins the identified definitions (`ObjectTypeDef`, `ActionTypeDef`, `FunctionDef`, …),
  so the meta ontology gains a `Model` object type, with ids filled in like the others.
- `PullOptions` and `DefinitionSelection` gain `modelNames?: string[]`. Unlike the other kinds,
  models are pulled by name only: omitted or empty selects none. A name the metadata doesn't have
  is left out rather than failing the pull, so an app can tell that a model isn't connected and
  say so.
- `ModelName<IR>` names a definition's models.
- Validation: names are unique, input media types aren't repeated, and a `policy.models` rule
  names a model that exists, once.
- Typed output isn't a capability. Every backend that can generate returns typed output or fails
  (see [Output](#output)), whether or not its provider has a schema mode.

## Requests

```ts
interface GenerateRequest {
    readonly model: string;
    /** Kept apart from messages, because providers place system instructions differently. */
    readonly instructions?: string;
    /** At least one. The first is the user's. */
    readonly messages: readonly GenerateMessage[];
    /** The output's type. Omitted: the result is text. */
    readonly output?: TypeDef;
    readonly maxOutputTokens?: number;
}
interface GenerateMessage {
    readonly role: "user" | "assistant";
    readonly content: readonly GeneratePart[];
}
type GeneratePart =
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "attachment"; readonly attachment: attachment };

interface GenerateResult<T> {
    readonly value: T; // the decoded output, or the text
    /** Output dropped while decoding, by path. Empty for text. */
    readonly issues: readonly ValidationIssue[];
    readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
}
```

- The types, `validateGenerateRequest`, the decoder and `toJsonSchema` are in
  `@party-stack/ontology-spec/models`. `GenerateRequestSchema` and `GenerateResultSchema` sit next
  to `ActionRequestSchema` in `ontology-backend/protocol`, for the RPC. The output type decodes with
  the IR's own `TypeDef` codec (`TypeDefSchema`).
- `validateGenerateRequest` checks that the model exists, that the first message is the user's,
  that no message is empty, that attachment parts are of a type the model takes, and the output
  type.
- Sampling settings (temperature, top-p) are left out. Providers differ, and reasoning models
  reject them.

### Output

Without `output`, `value` is the completion text. With it:

- The backend asks the provider for JSON of that type, using a schema mode where the provider has
  one, and instructions otherwise.
- The JSON is decoded against the type by shared code (`decodeGenerateOutput` in
  `ontology-backend`), not by each adapter, so every backend validates the same way. Leaves
  decode through the codec compiler that already checks function returns (`compileEffectSchemas`,
  which gains `typeSchema` for a type outside the definition). Enum and regex constraints hold,
  and dates and timestamps become Temporal values.
- One code fence around the JSON is tolerated. Anything that still doesn't parse fails
  `InvalidResponse`.

Decoding keeps what it can, since a scan that reads nine of ten fields should return nine. This is
the default, with no option to turn it on. A value is dropped only where its type already allows
it to be missing, so callers handle the gap anyway, and `issues` always says why:

- An invalid value under an `optional` becomes absent and adds an issue at its path.
- An invalid list element or map value invalidates the whole list or map. Lists are never
  returned with items silently missing.
- An invalid value at a required position invalidates its parent, up to the nearest `optional`.
- Struct fields the type doesn't declare are dropped, each with an issue.
- If the root is invalid, the call fails `ValidationFailed` with the issues.

An output type can't contain `attachment`, `encrypted`, `objectReference`, `result` or `unknown`.
A model can't produce these, or the engine can't check them. A request whose output type contains
one fails `InvalidRequest` before anything is sent.

### Describing the output to the provider

`toJsonSchema(ir, type, { dialect })` describes an output type to a model. It is its own walk over
`TypeDef`, not the JSON Schema Effect derives from the compiled codecs
(`Schema.toJsonSchemaDocument`):

- **Prompts.** It carries each field's `description` and display name, and each enum option's
  label next to its value, so a model can match the written answer "Yes, I agree" to the value
  `agree`. Effect's output has the bare values only.
- **Dialects.** Strict schema modes accept a subset of JSON Schema: every property listed as
  required, optional values written as nullable, no additional properties. `dialect: "strict"`
  produces that subset and rejects maps; the default is plain JSON Schema for instructions.
- **Refs.** Named types (`ref`) are inlined, or put under `$defs` when they recurse.

## Attachments

- Image parts are attachment handles, created with a new target:
  `ontology.attachments.create(file, { target: { kind: "generateInput", model } })`. The target
  checks the media type against the model's `inputMediaTypes`, through the same constraint code as
  `objectProperty` and `actionParameter` targets.
- Bytes stay in the replica's attachment store. Requests carry handles.
- The replica that runs `generate` reads each attachment part's bytes from its store and passes
  them to its backend with the request, as `inputs`.
- A parent reached over RPC has the attachments staged first, keeping their handles, as
  `rpcBackend.applyAction` does. The `Generate` payload carries handles only, and the server reads
  the bytes back from its own attachments. A replica server stores them in its replica, so they
  are never uploaded to a provider's attachment or media store.

## Backend contract (`ontology-backend`)

```ts
readonly generate?: (
    request: GenerateRequest,
    inputs: readonly { readonly attachment: attachment; readonly blob: Blob }[]
) => Effect.Effect<GenerateResult, BackendError>;
```

- Optional, like `aggregateSubset`. A replica whose backend has none fails `NotImplemented`.
  `guardBackend` and the definition-change follower wrap it like the other hooks, and a replica
  server passes its provider's through.
- Backends build it with `makeGenerate(ir, handler)`, which checks the request, runs the handler
  and decodes its output. A handler returns `{ output, usage? }`: the completion text, or parsed
  JSON. Provider adapters pass theirs to `makeOntologyBackend` as `generateOutput`; owned backends
  take `models: { [name]: handler }`.
- A call has no side effects, so retrying is safe. Adapters may retry `RateLimited` and
  `Unavailable`, and interruption stops a retry.
- Errors never carry prompts, images or completions. Causes stay `Redacted`, as elsewhere. The
  `Ontology.generate` span records the model, message and attachment counts, bytes, and whether
  the output is typed, never content.

## App API (`ontology`)

```ts
const result = await ontology.generate(
    {
        model,
        instructions,
        messages: [{ role: "user", content: [{ kind: "attachment", attachment }, { kind: "text", text }] }],
        output: o.struct({ fields: [...] }),
    },
    { signal }
);
```

- It is `generate({ model, … })`, not a property per model (`ontology.models.name(…)`). Apps
  often pick the model at runtime, as Streamline does from its settings, so the model belongs in
  the request. Provider model names also make poor property keys. `complete` was the other
  candidate, but it reads as completing an action. The call has the same shape as
  `query(q, { inputs, signal })`. A typed per-model shortcut can come later, for apps with a
  fixed model.
- It runs through the view's `run` helper with the caller's signal, as `query` and `decrypt` do.
  Aborting interrupts the fiber; over RPC the server's call is interrupted too, and the Foundry
  adapter's `call` helper aborts the HTTP request.
- With an output type written inline, `value` is typed by the same inference that types query
  inputs (`InferType`). With one built at runtime, it is `unknown`; without one, `string`.
- Function calls take the same option, `ontology.functions.name(parameters, { signal })`. Before
  this they ran without a signal and couldn't be cancelled.

## Server and replica (`ontology-replica`, `ontology-server`)

- `ReplicaService.generate` forwards to the backend, or fails `NotImplemented`. A child replica
  forwards to its parent, so a tab's call crosses the worker.
- The `Generate` RPC is in the helper RPCs next to `Query` and `ExecuteFunction`, with
  `protocolValueCodec` payloads. The policy view's allow-list gains `"Generate"`, and the
  operations client gains `generate`.

## Policy

```ts
policy: {
    models: [{ model: "reader", check: q.eq(q.context("role"), q.literal("member")) }],
}
```

- One rule per model, like `functions: [{ function, check }]`. Under a policy, a model without a
  rule is denied and left out of the definition clients see, as is one whose check is certainly
  false for the caller's context.
- A check reads `$context` only. Request fields aren't inputs to it, so a policy can't yet limit
  pages or bytes per role. No v0 caller needs that: a provider route such as Streamline mobile's
  device worker has no party-stack policy in front of it, and Foundry applies its own permissions.
- No `additionalObjects`: generation reads no objects.
- Through a policy server, an attachment part must be readable through the caller's policy view,
  which reads attachments through the objects that hold them. Images staged only for generation
  belong to no object, so they are refused there. That is the safe default: no caller can point a
  model at an attachment it can't read. Supporting them needs staging to record who staged an
  attachment ([known gaps](#known-gaps)).
- Providers still apply their own permissions. Foundry runs the call as the caller.

## Foundry (`foundry-ontology`)

### Models

- The meta backend answers `Model` rows for the names in a request. For each name it looks up
  `<name>.CreateChatCompletion` and `<name>.CreateChatVisionCompletion` with the Functions API's
  `Queries.get`.
    - A model exists when its chat function exists. Any other lookup failure fails the load.
    - Its vision function adds `image/jpeg`, `image/png` and `image/webp`, the image types Foundry
      takes that the ontology's image media types also have.
    - The display name is the name's last segment; a pull's `transform` can change it.
- We know of no Foundry endpoint that lists language models. A `Model` load without names returns
  no rows and isn't complete, so a cached meta replica never records "no models".

### `foundryGenerate.ts`

- **Function.** `<model>.CreateChatVisionCompletion` when any part is an attachment, otherwise
  `<model>.CreateChatCompletion`.
- **Messages.**
    - Vision: `{ role: "SYSTEM" | "USER" | "ASSISTANT", content: [{ type: "text", text } | { type: "genericMedia", genericMedia: { mimeType, content } }] }`,
      with images base64-encoded from the request's inputs.
    - Chat: `{ role: "system" | "user" | "assistant", content: string }`.
    - `instructions` become the system message. With `output`, it gains "Return JSON only, with
      no other text, matching this JSON Schema", followed by `toJsonSchema(ir, output)`.
- **Execute.** `@osdk/foundry.functions`'s `Queries.execute(client, apiName, { parameters: { messages } }, { preview: true })`,
  inside the adapter's `call` helper so interruption cancels the request. This is the Functions
  API, which executes global functions, not the ontology's `Queries.execute` that
  `executeFunction` uses. The package adds `@osdk/foundry.functions`, on the same 2.77 line as its
  other Foundry SDK packages.
- **Response.** `value.completion`, or `value` when it is a string; anything else fails
  `InvalidResponse`. `tokenUsage` becomes `usage` when present.
- **Errors.** `classifyFoundryFailure("foundry.generate", …)` maps 429 to `RateLimited`, a missing
  model function (404) to `NotFound`, and server errors to `Unavailable`. The adapter retries
  `RateLimited` and `Unavailable`, making up to 3 attempts and waiting 1 s and then 2 s. An image
  type Foundry can't take fails `InvalidRequest` before sending. A request Foundry rejects as too
  large (413) fails `InvalidRequest` with a message saying so, and isn't retried.
- **Not sent.** `maxOutputTokens`: these functions take messages only.
- **Limits.** The adapter enforces no page or size limits of its own. Foundry doesn't publish its
  limits through an API, so the adapter would only be guessing. Apps set the limits they want.

The adapter can later move to Foundry's LLM proxy, which has native JSON-schema output and
streaming. Apps don't change when it does.

## Owned backends

```ts
makeOwnedBackend({ …, models: { reader: (request, inputs) => Effect.succeed({ output: "…" }) } });
```

- Storage backend options take `models` next to `functions`. In `@party-stack/ontology`'s
  authoring backend (`makeStorageOntologyBackend`), handlers are Promise-based and also receive
  the execution context.
- A model in the IR without a handler fails `NotImplemented`.
- This lets an app's local sandbox register a fixed model, so flows that call a model can be
  tested end to end without a provider.

## Streamline, after v0

- The mobile host selection adds `modelNames` with Streamline's supported models. Scanning is
  enabled when the device is online and the host's definition includes the preferred model. When
  it doesn't (no model is configured, or Foundry doesn't have it), the app says no AI model is
  connected. Changing the model in Settings doesn't reopen the host.
- Pages become attachments with the `generateInput` target, and the scan is one
  `generate({ model, instructions, messages, output }, { signal })`.
- The output type is built from the action's parameter types, which are already in the host's
  definition. For each field it holds candidate values with their sources, plus a list of fields
  left unfilled and why. More than one distinct candidate is a conflict, which the app skips.
- The Foundry client, token and message handling leave the scanner, and so do its type, enum and
  regex checks. Length bounds (`TypeDef` has no length constraint), protecting manual edits,
  conflicts, page and size limits, and the summary stay in the app.

## Testing

- **`ontology-spec`:** each decoding rule (optional drop, list invalidation, required bubbling,
  undeclared fields, enums, regexes, dates, timestamps, an invalid root); fenced JSON; output-type
  and request checks; model and model-policy validation; `toJsonSchema` with descriptions, enum
  labels, the strict dialect, recursion through `$defs` and unions. A mutation check: keeping a
  list's valid elements fails the list test.
- **`ontology-backend`:** owned handlers with typed and text output; requests rejected before a
  handler runs; unparseable and mismatched output, with no output content in the error; a model
  without a handler; a provider's `generateOutput`; pulling models by name.
- **End to end (`ontology`):** an in-process view generating typed output from an image; a view
  over a local server, staging its image there; aborting a call interrupts the model at the
  server. A mutation check: dropping the signal makes the abort test fail.
- **Policy (`ontology-server`):** a model with a passing rule works, one whose check fails and one
  without a rule are hidden and refused, and neither reaches its handler. A mutation check:
  removing the model check fails the test.
- **`foundry-ontology`:** vision and chat function choice, roles, base64 images and the system
  message with the schema; usage; retries on 429; no retry on 413; refusing an image type before
  sending; a missing completion; model lookup by chat and vision function; an unnamed model load
  that isn't complete.
- Not yet: a check against a live Foundry stack, and the HTTP and worker transports, which carry
  the same RPC as the local one tested.

## Known gaps

- Through a policy server, images staged for generation are refused (see [Policy](#policy)).
- Generated ontology types (`ontology generate`) don't list models yet, so a request's `model` is
  a `string` rather than a union of names.

## Not in v0

- **Streaming:** a `Stream` of text deltas over the NDJSON HTTP RPC and the worker port.
- **Tool calls.**
- **Conversations:** multi-turn requests work, but there is no conversation object.
- **Sampling settings.**
- **Foundry's LLM proxy and native schema modes.**
- **Model listing on Foundry.**
- **Length constraints in `TypeDef`.**
- **Usage limits, quotas and cost accounting.**
- **Input limits in `ModelDef`:** pages or bytes per request, so the engine could reject a request
  before sending it and the UI could show the limit. They wait for a provider that publishes real
  limits, or a second app that needs the same numbers.
- **Policy checks that read the request:** limits on pages, bytes or models per role. They wait
  for a caller behind a policy server that needs them, such as public forms.
- **Input other than images:** PDFs, audio.

## Next

- **v1: streaming and tool calls.** Chat and agent loops can then move onto the ontology, and the
  Foundry adapter can move to the LLM proxy.
- **Streamline:** move form scanning onto `generate`, then remove its direct Foundry client.
