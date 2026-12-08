import { Queries } from "@osdk/foundry.functions";
import type { OntologyClient } from "@party-stack/foundry-client";
import type { Model as MetaModel } from "@party-stack/ontology-spec/meta";

/** A Foundry language model's chat function, in the Functions API. */
export const foundryChatFunction = (model: string) => `${model}.CreateChatCompletion`;
/** A Foundry language model's vision function, which also takes images. */
export const foundryVisionFunction = (model: string) => `${model}.CreateChatVisionCompletion`;
/** Image types a vision function takes that the ontology's image media types also have. */
export const foundryVisionMediaTypes = ["image/jpeg", "image/png", "image/webp"] as const;

const missing = (cause: unknown) => {
    const error = cause as { errorName?: unknown; statusCode?: unknown } | undefined;
    return error?.errorName === "QueryNotFound" || error?.statusCode === 404;
};

const findFunction = (client: OntologyClient, apiName: string) =>
    Queries.get(client, apiName, { preview: true }).catch((cause: unknown) => {
        if (missing(cause)) return undefined;
        throw cause;
    });

/**
 * The named language models that exist. Foundry has no listing of them that we know of, so
 * models are found by name only: a model exists when its chat function does, and takes images
 * when its vision function exists too. A name Foundry doesn't have finds nothing.
 */
export async function getFoundryModels(
    opts: { client: OntologyClient },
    names: readonly string[]
): Promise<MetaModel[]> {
    const found = await Promise.all(
        [...new Set(names)].map(async (name): Promise<MetaModel | undefined> => {
            const [chat, vision] = await Promise.all([
                findFunction(opts.client, foundryChatFunction(name)),
                findFunction(opts.client, foundryVisionFunction(name)),
            ]);
            if (!chat) return undefined;
            return {
                id: name,
                name,
                displayName: name.split(".").at(-1) || name,
                inputMediaTypes: vision ? [...foundryVisionMediaTypes] : [],
            };
        })
    );
    return found.filter((model): model is MetaModel => model !== undefined);
}
