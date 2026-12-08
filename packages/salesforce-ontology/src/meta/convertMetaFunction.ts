import { salesforceStandardActionTypeId } from "../utils/ids.js";
import { convertSalesforceInvocableParameterType } from "./convertMetaTypeDef.js";
import type { Function as MetaFunction } from "@party-stack/ontology-spec/meta";
import type {
    SalesforceInvocableActionDescribe,
    SalesforceInvocableActionParameter,
    SalesforceSObjectDescribe,
} from "@party-stack/salesforce-client";

function sObjectDescribeFor(
    parameter: SalesforceInvocableActionParameter,
    describes: ReadonlyMap<string, SalesforceSObjectDescribe>
): SalesforceSObjectDescribe | undefined {
    const name = parameter.sobjectType ?? parameter.sObjectType;
    return name ? describes.get(name) : undefined;
}

export function convertSalesforceMetaStandardFunction(
    describe: SalesforceInvocableActionDescribe,
    sObjectDescribes: ReadonlyMap<string, SalesforceSObjectDescribe> = new Map()
): MetaFunction {
    return {
        id: salesforceStandardActionTypeId(describe.name),
        name: describe.name,
        displayName: describe.label ?? describe.name,
        description: describe.description ?? undefined,
        parameters: (describe.inputs ?? []).map((parameter) => ({
            name: parameter.name,
            displayName: parameter.label ?? parameter.name,
            description: parameter.description ?? undefined,
            type: convertSalesforceInvocableParameterType(
                parameter,
                sObjectDescribeFor(parameter, sObjectDescribes)
            ),
        })),
        returnType: {
            kind: "struct",
            value: {
                fields: (describe.outputs ?? []).map((output) => ({
                    name: output.name,
                    displayName: output.label ?? output.name,
                    description: output.description ?? undefined,
                    type: convertSalesforceInvocableParameterType(
                        output,
                        sObjectDescribeFor(output, sObjectDescribes)
                    ),
                })),
            },
        },
    };
}
