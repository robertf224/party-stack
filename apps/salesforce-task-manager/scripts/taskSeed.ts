import { seedOntology, type SeedDescription } from "@party-stack/ontology-seed";
import ontology from "../src/ontology/ontology.js";

export const startMs = Date.UTC(2025, 0, 1);
export function taskSeed(count: number, seed: number) {
    const users = Math.max(10, Math.floor(count / 100));
    const description: SeedDescription = {
        version: 1,
        seed,
        objects: {
            User: {
                count: users,
                properties: {
                    Name: { kind: "name" },
                    Email: { kind: "text", template: "user-{index}@example.invalid" },
                },
            },
            Task: {
                count,
                properties: {
                    Subject: { kind: "text", template: "Follow up on ticket {key}" },
                    CreatedDate: { kind: "timestamp", startMs, stepMs: 1000 },
                    LastModifiedDate: { kind: "timestamp", startMs, stepMs: 1000 },
                    OwnerId: { kind: "reference", target: "User", hot: { count: 3, probability: 0.8 } },
                },
            },
        },
    };
    return seedOntology(ontology, description);
}
