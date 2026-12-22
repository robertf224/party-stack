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
            { name: "makeOntologyReplica" },
            { name: "ScopedOntologyReplicaOptions", isTypeOnly: true },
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

    const factory = "make" + opts.outputFactoryName.replace(/^create/, "");
    const scoped = `makeOntologyReplica<${opts.ontologyTypeName}, ${opts.ontologyTypeName}Context>`;
    sourceFile.addFunction({
        name: factory,
        isExported: true,
        parameters: [{ name: "opts", type: `ScopedOntologyReplicaOptions<${opts.ontologyTypeName}Context>` }],
        returnType: `ReturnType<typeof ${scoped}>`,
        statements: `return ${scoped}({ ...opts, ir: ${ontologyImportName} });`,
    });
    return sourceFile.getFullText().trim();
}
