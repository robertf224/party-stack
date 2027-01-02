import { Project, VariableDeclarationKind } from "ts-morph";
import { stringOptions } from "../ir/choices.js";
import { checkTypeName } from "./utils/modelNames.js";
import type { OntologyIR } from "../ir/generated/types.js";

export function generateConstants(schema: Pick<OntologyIR, "types">): string {
    const project = new Project({ useInMemoryFileSystem: true });
    const sourceFile = project.createSourceFile("constants.ts", "");
    const enumTypes = schema.types.flatMap(({ name, type }) => {
        if (type.kind !== "string") return [];
        const options = stringOptions(type.value);
        return options ? [{ name, options }] : [];
    });

    for (const type of enumTypes) {
        const optionsName = `${checkTypeName(type.name)}Options`;
        sourceFile.addVariableStatement({
            isExported: true,
            declarationKind: VariableDeclarationKind.Const,
            declarations: [
                {
                    name: optionsName,
                    initializer: `${JSON.stringify(type.options)} as const`,
                },
            ],
        });
    }

    if (enumTypes.length === 0) {
        sourceFile.addExportDeclaration({});
    }

    const declarations = sourceFile.getVariableStatements();
    for (const declaration of declarations.slice(0, -1)) {
        declaration.appendWhitespace("\n");
    }

    return sourceFile.getFullText().trim();
}
