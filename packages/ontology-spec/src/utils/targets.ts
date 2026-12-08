import type { OntologyIR } from "../ir/generated/types.js";
import type { ActionTypeName, ObjectTypeName, FunctionName, ModelName, TypeName } from "./typeNames.js";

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

/** An image for a generation request, checked against the model's input media types. */
export type OntologyGenerateInputTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "generateInput";
    model: ModelName<IR>;
};

export type OntologyAttachmentCreateTarget<IR extends OntologyIR = OntologyIR> =
    | OntologyAttachmentBindingTarget<IR>
    | OntologyGenerateInputTarget<IR>;

export type OntologyFunctionParametersTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "functionParameters";
    function: FunctionName<IR>;
};

export type OntologyFunctionReturnTarget<IR extends OntologyIR = OntologyIR> = {
    kind: "functionReturn";
    function: FunctionName<IR>;
};
