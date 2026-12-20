import { Project } from "ts-morph";
import type { OntologyIR } from "../ir/generated/types.js";

export interface GenerateLiveOpts {
    ontologyImportPath: string;
    ontologyTypesImportPath: string;
    ontologyRuntimeImportPath: string;
    ontologyTypeName: string;
    outputFactoryName: string;
}

export function generateLive(ir: OntologyIR, opts: GenerateLiveOpts): string {
    const ontologyImportName = "ontology";
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("live.ts", "");

    sourceFile.addImportDeclaration({
        moduleSpecifier: opts.ontologyRuntimeImportPath,
        namedImports: [
            { name: "createOntologyReplica" },
            {
                name: "OntologyReplicaFactoryOptions",
                isTypeOnly: true,
            },
            {
                name: "OntologyReplica",
                isTypeOnly: true,
            },
        ],
    });
    sourceFile.addImportDeclaration({
        moduleSpecifier: opts.ontologyImportPath,
        defaultImport: ontologyImportName,
    });
    sourceFile.addImportDeclaration({
        moduleSpecifier: opts.ontologyTypesImportPath,
        namedImports: [opts.ontologyTypeName, `${opts.ontologyTypeName}Context`],
        isTypeOnly: true,
    });
    sourceFile.addFunction({
        name: opts.outputFactoryName,
        isExported: true,
        isAsync: true,
        parameters: [
            {
                name: "opts",
                type: `OntologyReplicaFactoryOptions<${opts.ontologyTypeName}Context>`,
            },
        ],
        returnType: `Promise<OntologyReplica<${opts.ontologyTypeName}>>`,
        statements: `return createOntologyReplica<${opts.ontologyTypeName}, ${opts.ontologyTypeName}Context>({
            ...opts,
            ir: ${ontologyImportName},
        });`,
    });

    return sourceFile.getFullText().trim();
}
