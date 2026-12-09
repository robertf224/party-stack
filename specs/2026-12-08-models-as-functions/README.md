# Models as functions

Status: v0 implemented, as an alternative to [#303](https://github.com/robertf224/party-stack/pull/303),
which adds models as their own concept with `LiveOntology.generate`. This one makes a model a
function that follows a standard contract, and gives functions what models need. One request,
one response; streaming and tool calls are [next](#next).

## Why

Apps that call a language model talk to the provider directly. Streamline's mobile app fills a
form from photos of a paper copy. To do it, it builds a Foundry SDK client in the UI, writes
Foundry's message format with base64 images, can't cancel the call, and re-implements type checks
on the result. Moving that behind the ontology takes the provider out of the app, makes calls
cancellable and covered by policies, checks results the same way everywhere, and works with owned
backends, so a local sandbox can register a fake model.

A model is a function: input in, output out. What models need that functions didn't have:

1. **A return type the caller supplies.** What comes back depends on the form being filled, so
   the caller passes the type, like a generic's type argument.
2. **Image inputs.** Function calls send staged attachment bytes along, as actions do.
3. **A standard contract.** One parameter shape that each adapter translates to its provider, so
   apps never write a provider's message format.

The first two are general function features. The third is a contract a function declares.

## Return types the caller supplies (`ontology-spec`)

`FunctionDef` gains `returnTypeArgument?: string`, naming a parameter whose value is a type
(`TypeDef`). The caller passes the return type there; `returnType` is the default when it passes
none.

```ts
{
    name: "lookup",
    parameters: [{ name: "shape", displayName: "Shape", type: o.optional({ type: o.unknown({}) }) }],
    returnType: o.unknown({}),
    returnTypeArgument: "shape",
}
```

- The argument parameter is an optional `unknown`; validation checks that. The backend checks
  that the value passed is a `TypeDef` a model can produce (no attachments, encrypted values,
  object references, results or `unknown`), failing `InvalidRequest` before the call runs.
- A call returns a `FunctionResult<T> = { value, issues }`. The result is decoded against the
  type keeping what it can:
    - an invalid value under an `optional` is dropped, with an issue at its path;
    - an invalid list element or map value drops the whole list or map;
    - an invalid value at a required position invalidates its parent, up to the nearest
      `optional`;
    - undeclared fields are dropped with an issue;
    - only an invalid root fails, with `ValidationFailed`.

    Leaves decode through the codecs that check function returns (via the compiler's new
    `typeSchema`), so enums and regexes hold and dates become Temporal values. Text results are
    taken as written; others may be JSON text, tolerating one code fence, or parsed values.

- Generated ontology types carry `returnTypeArgument`, and `LiveOntology` types such a function as
  generic: `ontology.functions.fill({ ..., shape: o.struct(...) })` resolves to a
  `FunctionResult` whose value is inferred from the type written inline (`unknown` for one built
  at runtime, the default type without one).
- This is one type argument, bound by one parameter, used as the whole return type. Type
  parameters used inside other types (a result struct holding `T`) would need a new `TypeDef`
  kind; v0 doesn't need them.

## Image inputs

- `ontology.attachments.create(file, { target: { kind: "functionParameter", function, parameter } })`
  stages an attachment for a function parameter. The target resolves to the attachment type
  inside the parameter's type (through lists, structs and unions), and checks the file against it.
- When a replica runs a function, it reads the bytes of attachments in the parameters that are
  staged locally and sends them with the call, as `attachmentUploads`, using the same rule as
  actions: remote handles are never downloaded.
- `executeFunction(name, parameters, attachmentUploads?)` takes them. Over RPC they are staged on
  the parent first, keeping their handles, so `ExecuteFunction` carries handles only. A replica
  server runs functions through its replica, so the staged bytes reach its provider.
- Owned handlers read attachments with `attachments.blob(value)`, from the call's uploads or the
  backend's own storage.

## The model contract

`FunctionDef` gains `contract?: "model"`. `modelFunction({ name, displayName, inputMediaTypes })`
builds one:

| Parameter         | Type                                                                                                     |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `instructions`    | optional string                                                                                          |
| `messages`        | list of `{ role: "user" \| "assistant", content: list<union { text: string, attachment: attachment }> }` |
| `output`          | optional unknown: the return type argument                                                               |
| `maxOutputTokens` | optional integer                                                                                         |

It returns text by default (`returnType: string`, `returnTypeArgument: "output"`). The attachment
variant exists only when the model takes images, constrained to its `inputMediaTypes`, so
`modelInputMediaTypes(ir, fn)` reads them back and `modelInputTarget(name)` is the attachment
target for its images.

```ts
const { attachment } = await ontology.attachments.create(photo, { target: modelInputTarget(model) });
const { value, issues } = await ontology.functions[model]!(
    {
        instructions,
        messages: [{ role: "user", content: [{ kind: "attachment", value: attachment }, { kind: "text", value: "Fill it." }] }],
        output,
    },
    { signal }
);
```

- Validation checks that a function claiming the contract follows it.
- Before a model call runs, the backend checks its parameters against the contract's types (the
  image types included), that there's a message, that the first is the user's, and that none is
  empty. Provider adapters don't otherwise check function parameters.
- `modelFunctions(ir)` lists a definition's models.

### Where models differ from other functions

These are the special cases this design carries:

- **No read transaction.** An owned model function's handler waits on a provider, so it runs
  outside the read transaction, and its `tx` can't read objects. The policy check still runs, in
  a short transaction of its own. Holding a transaction across a network call would block
  writers, and an IndexedDB transaction would end mid-call.
- **Lookup by name.** Providers may run models they can't list (Foundry can't), so a load of
  every function can't stand for them: a cached meta replica would answer later model lookups
  from it as missing. The meta ontology gains a `Model` object type whose rows are model function
  definitions, looked up by name only. `modelNames` pulls them: omitted or empty adds none, and a
  name the metadata doesn't have is left out, so an app can say a model isn't connected.
- **Adapter routing.** The Foundry adapter sends a `model` function to the Functions API instead
  of the ontology's function endpoint.

## Policy

Model functions are functions, so `policy.functions` rules authorize them, with no new policy
kind: a model without a passing rule is refused and left out of the definition clients see. Their
checks can read the call's parameters, as other function checks can.

Through a policy server, an attachment must be readable through the caller's policy view, which
reads attachments through the objects that hold them, so images staged only for a call are
refused there. That is the safe default; supporting them needs staging to record who staged an
attachment.

## Cancellation

`ontology.functions.name(parameters, { signal })` takes a signal for every function. Aborting
interrupts the call; over RPC the server's call is interrupted too, and the Foundry adapter aborts
its HTTP request.

## Foundry (`foundry-ontology`)

- **Models.** The meta backend answers `Model` rows for names. A model exists when
  `<name>.CreateChatCompletion` exists in the Functions API, and takes JPEG, PNG and WebP images
  when `<name>.CreateChatVisionCompletion` does. An unnamed `Model` load returns nothing and isn't
  complete.
- **Calls.** A `model` function goes to the vision function when a message has an image, and the
  chat function otherwise, with the output type as JSON Schema in the system message (Foundry's
  chat functions have no schema mode). The completion text comes back, and the backend decodes it.
  Rate limits and unavailability are retried up to three attempts; a 413 fails `InvalidRequest`
  without retrying. Token usage is recorded on the span. `maxOutputTokens` isn't sent.
- Other Foundry functions ignore attachment uploads in v0: uploading them to Foundry as
  attachments, as actions do, is separate work.
- Adds `@osdk/foundry.functions` on the same 2.77 line as the other Foundry SDK packages.

Salesforce metadata answers model lookups with none.

## Compared with #303

|              | Models as functions (this)             | Models as a concept (#303)          |
| ------------ | -------------------------------------- | ----------------------------------- |
| Definition   | `functions` with `contract: "model"`   | `models`                            |
| Call         | `ontology.functions[model](params)`    | `ontology.generate({ model, ... })` |
| Typed output | functions gain `returnTypeArgument`    | `output` on the request             |
| Images       | function calls gain attachment uploads | `generate` stages images            |
| Policy       | `policy.functions`                     | `policy.models`                     |
| RPC          | `ExecuteFunction`                      | new `Generate`                      |
| Meta         | `Model` rows of function definitions   | `Model` rows of model definitions   |
| Usage        | on the span                            | in the result                       |

What carries over unchanged: the decoder, `toJsonSchema`, the Foundry translation, model lookup
and cancellation. Generic returns and function attachment uploads are useful to functions beyond
models. The cost is the special cases above: models don't run in a transaction, are looked up by
name, and are routed differently by adapters.

## Testing

- **`ontology-spec`:** the decoder's rules; `toJsonSchema`; the model contract (building,
  validation, image types, the attachment target); return type arguments (resolution, rejecting
  values that aren't types); model call checks.
- **`ontology-backend`:** owned model functions outside a transaction with attachment bytes; text
  results; a generic function that isn't a model; calls rejected before running and results
  without content in errors; provider results decoded the same way; model pulls by name.
- **End to end (`ontology`):** an in-process view calling a model function with an image, with
  compile-time checks that the value is inferred; a view over a local server, staging the image
  there; aborting interrupts the call at the server.
- **Policy:** a model function with a passing rule works; a failing rule and no rule hide and
  refuse it.
- **`foundry-ontology`:** vision and chat calls, message shape and schema, retries, 413, refused
  images, missing completions, model lookup, unnamed model loads.
- Mutation check: running a model function inside the transaction fails its test.
- Not yet: a live Foundry stack.

## Not in v0

- Streaming: a `stream<T>` type, like `list` and `optional`, for function results.
- Tool calls, conversations, sampling settings, Foundry's LLM proxy and native schema modes.
- Type parameters inside other types.
- Uploading attachment inputs to Foundry for ordinary Foundry functions.
- Usage in results, quotas, cost accounting, and input limits.

## Next

- `stream<T>` and streaming function calls, then tool calls (tools can be functions and actions
  under policy).
- Decision models in queries, with the [functions-in-queries](../2026-12-05-functions-in-queries/README.md)
  design: caching by arguments is a choice there, and per-row calls need batching.
