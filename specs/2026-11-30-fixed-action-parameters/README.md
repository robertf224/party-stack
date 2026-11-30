# Fixed action parameters

## Status

Agreed direction, not built. A follow-up to the system ontology and live definitions work.

## BLUF

A policy can bind an action parameter to a value the server supplies (`ActionPolicy.bind`). Today
projection removes a bound parameter from the definition a client sees. A binding marked
`visible` should instead stay in the client's definition as a **fixed parameter**: its
`defaultValue` is the binding's expression and it carries `fixed: true`. Clients read, display
and predict with it like any parameter; the server still enforces it.

## Problems this solves

1. **Display.** A client should show the value the server fixes, read-only: for example the post
   being approved, in a form's markdown.
2. **Use in expressions, with types.** Other parameters' defaults, conditions and lookups need the
   value typed as the parameter is (an object reference, say). Client-side predictions and checks
   need it too, and today cannot see bound parameters at all.
3. **One source of truth.** Applications pass the same values to their forms separately from the
   policy that binds them, and the two can disagree.
4. **Following definition changes.** A binding should not depend on context computed from the
   definition when a route opens.
5. **Not leaking.** Some bindings are server-only values. Showing one must be opt-in.

## Today

- Projection drops bound parameters from the visible action and substitutes each binding's
  expression into other parameters' defaults (`projectFixedActionParameterValuesInDefaults`).
- A binding that reads context substitutes a typed context reference, so lookups in defaults keep
  working. A literal binding substitutes an untyped literal, which loses the parameter's type.
- Applications therefore expose fixed values as typed context, and separately pass them to their
  forms.

## Design

```ts
// Policy: opt in per binding.
bind: [{ parameter: "post", expression: literal("post-123"), visible: true }];

// The action the client sees keeps the parameter.
{ name: "post", type: objectReference("Post"), defaultValue: literal("post-123"), fixed: true }
```

- `ActionParameterBinding` gains `visible?: boolean` (default false: hidden, as today).
- Action parameters gain `fixed?: boolean`, in the IR schema, the meta ontology's action
  parameters, and the contract hash.
- Projection keeps a visible bound parameter, sets its `defaultValue` to the binding's expression
  and marks it `fixed`. Hidden bindings are projected as today.
- A default is used when the caller leaves a value out. A fixed parameter always takes its value:
  a caller may omit it or send the same value; a different value is rejected (`InvalidRequest`).
- Clients resolve the value through the existing default resolution (`resolveParameters`), so
  predictions and validation see it. Forms show fixed parameters read-only.
- The type comes from the parameter, so a literal binding keeps its object-reference type.
  Bindings become plain literals rebuilt with the policy whenever the definition changes, and
  nothing needs binding as context when a route opens.

## Alternatives considered

- **Let clients read context.** Solves display and typed defaults only. Clients would need to map
  context fields to parameters, predictions still miss the parameter, and context is still bound
  when the route opens.
- **Action-level named constants** that expressions reference. Typed, but not a parameter, so
  forms cannot show it as one.

## Migration

Applications that bind fixed values through context and pass them to their forms separately move
to visible literal bindings, then drop the context and the separate form values.
