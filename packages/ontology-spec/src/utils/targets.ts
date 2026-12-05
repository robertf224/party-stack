import type { OntologyIR } from "../ir/generated/types.js";
import type { ActionTypeName, ObjectTypeName, FunctionTypeName, TypeName } from "./typeNames.js";

// TODO: allow more nested targets

export type OntologyTypeTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "type";
    name: TypeName<IR>;
};

export type OntologyObjectTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "object";
    name: ObjectTypeName<IR>;
};

export type OntologyObjectPropertyTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "objectProperty";
    objectType: ObjectTypeName<IR>;
    property: string;
};

export type OntologyActionParametersTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "actionParameters";
    actionType: ActionTypeName<IR>;
};

export type OntologyActionParameterTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "actionParameter";
    actionType: ActionTypeName<IR>;
    parameter: string;
};

export type OntologyAttachmentBindingTarget<IR extends OntologyIR = OntologyIR> =
    | OntologyObjectPropertyTarget<IR>
    | OntologyActionParameterTarget<IR>;

export type OntologyAttachmentCreateTarget<IR extends OntologyIR = OntologyIR> =
    OntologyAttachmentBindingTarget<IR>;

export type OntologyFunctionParametersTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "functionParameters";
    functionType: FunctionTypeName<IR>;
};

export type OntologyFunctionReturnTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "functionReturn";
    functionType: FunctionTypeName<IR>;
};
