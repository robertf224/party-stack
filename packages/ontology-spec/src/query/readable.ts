import type { PolicyDef, QuerySelection } from "../ir/generated/types.js";

// Retain only literal source/field names. A dynamic path may select any one
// property and an ordinary array may be empty. Neither proves a grant.
type Literal<S, All = S> = S extends string
    ? string extends S
        ? never
        : [All] extends [S]
          ? S
          : never
    : never;
type Arms<C> = C extends { branches: Array<{ select: infer S }> }
    ? S | (C extends { else: infer E } ? E : [])
    : [];
type Previous = [0, 0, 1, 2, 3, 4, 5, 6, 7, 8];

// keyof a union intersects all alternatives. A field inside a nested query
// may depend on a matching child, so it never proves an ancestor field.
type VisibleArm<S, Binding, D extends number> = S extends unknown
    ? Record<Selected<S, Binding, D>, true>
    : never;
type Selection<S, Binding, D extends number> = S extends {
    kind: "field";
    value: {
        expression: {
            kind: "getAt";
            value: {
                source: { kind: "localReference"; value: { name: Literal<Binding> } };
                path: [infer P];
            };
        };
    };
}
    ? Record<Literal<P>, true>
    : S extends { kind: "selectCase"; value: infer C }
      ? VisibleArm<Arms<C>, Binding, Previous[D]>
      : {};
type Selected<S, Binding, D extends number> = D extends 0
    ? never
    : S extends readonly unknown[]
      ? number extends S["length"]
          ? never
          : { [I in keyof S]: keyof Selection<S[I], Binding, D> }[number] & string
      : never;

type Items<S> = S extends readonly (infer Item)[] ? Item : never;
type Grants<S, Name, D extends number = 8> = D extends 0
    ? {}
    : QuerySelection extends S
      ? {}
      : S extends {
              kind: "sub";
              value: {
                  query: {
                      from: { source: infer Source; binding: infer Binding };
                      select: infer Fields;
                  };
              };
          }
        ? | (Source extends { objectType: infer N }
                ? Name extends N
                    ? VisibleArm<Fields, Binding, D>
                    : never
                : {})
          | Grants<Items<Fields>, Name, Previous[D]>
        : S extends { kind: "selectCase"; value: infer C }
          ? Grants<Items<Arms<C>>, Name, Previous[D]>
          : never;
type Additional<P> = P extends { actions: Array<infer Action> }
    ? Action extends { additionalObjects: { select: infer S } }
        ? Items<S>
        : "additionalObjects" extends keyof Action
          ? QuerySelection
          : never
    : "actions" extends keyof P
      ? QuerySelection
      : never;
type Paths<P, Name> = P extends PolicyDef
    ? Grants<Items<P["objects"]["select"]> | Additional<P>, Name>
    : never;

/** The authored counterpart of actionReadProperties. Widened policy IR,
 * unresolved link sources and excessively deep plans give up the proof. */
export type Readable<P, Name, Properties> = [P] extends [undefined]
    ? keyof Properties
    : [Paths<P, Name>] extends [never]
      ? never
      : keyof Paths<P, Name> & keyof Properties;
