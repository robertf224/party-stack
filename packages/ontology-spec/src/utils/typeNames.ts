export type ArrayElement<T> = T extends readonly (infer Element)[] ? Element : never;

export type NamedTypes<Ontology> = Ontology extends { readonly types: infer Types }
    ? ArrayElement<Types>
    : never;

export type ObjectTypes<Ontology> = Ontology extends { readonly objectTypes: infer ObjectTypes }
    ? ArrayElement<ObjectTypes>
    : never;

export type ActionTypes<Ontology> = Ontology extends { readonly actionTypes: infer ActionTypes }
    ? ArrayElement<ActionTypes>
    : never;

export type FunctionTypes<Ontology> = Ontology extends {
    readonly functionTypes: infer FunctionTypes;
}
    ? ArrayElement<FunctionTypes>
    : never;

export type TypeName<Ontology> =
    NamedTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type ObjectTypeName<Ontology> =
    ObjectTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type ActionTypeName<Ontology> =
    ActionTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type FunctionTypeName<Ontology> =
    FunctionTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;
