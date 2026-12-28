import { it } from "@effect/vitest";
import { schema as s } from "@party-stack/ontology-spec";
import { Effect } from "effect";
import { objectDocument } from "../queryPlanner.js";
import { objectSubset } from "../subset.js";
import { interestKey, queryInterests } from "./interests.js";

it.effect(
    "private identity wakes target just the owning account and preserve ordinary directory reads",
    ({ expect }) =>
        Effect.gen(function* () {
            const object = s.objectType({ primaryKey: "id", properties: { id: s.integer() } });
            const ir = s.ontology({
                id: "app",
                user: s.optional(s.objectReference("Account", "integer")),
                objectTypes: { Account: object, Task: object },
            });
            const tasks = objectDocument(objectSubset("Task"));
            const interests = yield* queryInterests(ir, tasks, undefined, 0);
            expect(interests.sort()).toEqual([interestKey("Task"), interestKey("Account", 0)].sort());
            expect(yield* queryInterests(ir, tasks)).toEqual([interestKey("Task")]);
            const read = yield* queryInterests(ir, objectDocument(objectSubset("Account")), undefined, 0);
            expect(read).toContain(interestKey("Account"));
        })
);
