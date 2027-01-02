import type { Deprecation } from "../../ir/index.js";
import type { JSDocStructure, OptionalKind } from "ts-morph";

export function buildJsDocs(opts: {
    description?: string;
    deprecated?: Deprecation;
}): OptionalKind<JSDocStructure>[] | undefined {
    const { description, deprecated } = opts;
    if (!description && !deprecated) return undefined;

    const safe = (text: string | undefined) => text?.replaceAll("*/", "*\\/");
    return [
        {
            description: safe(description),
            tags: deprecated ? [{ tagName: "deprecated", text: safe(deprecated.message) }] : undefined,
        },
    ];
}
