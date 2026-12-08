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

export type Functions<Ontology> = Ontology extends {
    readonly functions: infer Functions;
}
    ? ArrayElement<Functions>
    : never;

export type TypeName<Ontology> =
    NamedTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type ObjectTypeName<Ontology> =
    ObjectTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type ActionTypeName<Ontology> =
    ActionTypes<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type FunctionName<Ontology> =
    Functions<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;

export type Models<Ontology> = Ontology extends { readonly models?: infer Models }
    ? ArrayElement<Models>
    : never;

export type ModelName<Ontology> =
    Models<Ontology> extends { readonly name: infer Name } ? Extract<Name, string> : never;
