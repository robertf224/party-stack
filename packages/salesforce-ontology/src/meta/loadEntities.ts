import { Effect } from "effect";
import type { SalesforceClientService, SalesforceSObjectDescribe } from "@party-stack/salesforce-client";

/** Describe sObjects, skipping ones this user can't describe. */
export const describeSObjects = (
    client: SalesforceClientService,
    names: readonly string[]
): Effect.Effect<SalesforceSObjectDescribe[]> =>
    Effect.forEach(
        [...new Set(names)],
        (name) => client.describeSObject(name).pipe(Effect.orElseSucceed(() => undefined)),
        { concurrency: "unbounded" }
    ).pipe(
        Effect.map((describes) =>
            describes.filter((describe): describe is SalesforceSObjectDescribe => describe !== undefined)
        )
    );
