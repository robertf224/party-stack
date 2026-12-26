import { describe, expect, it } from "vitest";
import { generateLive } from "./live.js";

describe("generateLive", () => {
    it("combines runtime value and type imports", () => {
        const output = generateLive(
            {
                types: [],
                objectTypes: [],
                linkTypes: [],
                actionTypes: [],
                functions: [],
            },
            {
                ontologyImportPath: "../ontology.js",
                ontologyTypesImportPath: "./types.js",
                ontologyRuntimeImportPath: "@party-stack/ontology",
                ontologyTypeName: "ExampleOntology",
                outputFactoryName: "createExampleOntologyReplica",
            }
        );

        expect(output).toContain(
            'import { createOntologyReplica, makeOntologyReplica, type ScopedOntologyReplicaOptions, type OntologyReplicaFactoryOptions, type OntologyReplica } from "@party-stack/ontology";'
        );
        expect(output).toContain("export function makeExampleOntologyReplica(");
        expect(output.match(/from "@party-stack\/ontology";/g)).toHaveLength(1);
    });
});
