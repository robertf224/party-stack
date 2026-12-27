import { schema as s, type ObjectOf } from "@party-stack/ontology-spec";
import { context, eq, field, or, selectField, sub } from "@party-stack/ontology-spec/query/ir";
import { RuntimeError } from "@party-stack/runtime";
import { Effect } from "effect";
import { Temporal } from "temporal-polyfill";
import type { OwnedStorageService } from "./owned.js";
import type { Run } from "./workflowStore.js";

const properties = {
    id: s.string(),
    action: s.string(),
    requestedBy: s.optional(s.string()),
    runAs: s.string(),
    status: s.oneOf([
        "pending",
        "running",
        "waiting",
        "sleeping",
        "retrying",
        "completed",
        "failed",
        "uncertain",
    ]),
    step: s.integer(),
    steps: s.integer(),
    attempts: s.integer(),
    createdAt: s.timestamp(),
    updatedAt: s.timestamp(),
    wakeAt: s.optional(s.timestamp()),
    finishedAt: s.optional(s.timestamp()),
    failure: s.optional(s.string()),
};

/** Readable by the requester and execution account. There is no generic
 * access to the workflow tables, their payloads, or arbitrary runs by id. */
export const workflowOntology = s.ontology({
    id: "party-stack.workflow",
    context: { type: s.struct({ user: s.string() }) },
    objectTypes: { WorkflowRun: s.objectType({ primaryKey: "id", properties }) },
    policy: {
        objects: {
            select: [
                sub("runs", {
                    from: { source: { objectType: "WorkflowRun" }, binding: "r" },
                    where: or(
                        eq(field("r", "requestedBy"), context("user")),
                        eq(field("r", "runAs"), context("user"))
                    ),
                    select: Object.keys(properties).map((k) => selectField(k, field("r", k))),
                }),
            ],
        },
    },
});

export type WorkflowRun = ObjectOf<typeof workflowOntology.Type, "WorkflowRun">;

export interface WorkflowReporting {
    readonly runAs: string;
    readonly storage: Pick<OwnedStorageService, "putInTransaction">;
}

export interface Submission {
    readonly action: string;
    readonly requestedBy?: string;
}

/** Explicit allow list. Neither the private lease deadline nor error messages
 * are part of the public row. Publish in the same commit as the checkpoint. */
export const reportProgress = (reporting: WorkflowReporting, run: Run, now: number) => {
    const { submission, status, deadline } = run;
    if (!submission) return Effect.void;
    const finished = status === "completed" || status === "failed" || status === "uncertain";
    const updatedAt = Temporal.Instant.fromEpochMilliseconds(now);
    const row: WorkflowRun = {
        id: run.id,
        action: submission.action,
        ...(submission.requestedBy !== undefined && { requestedBy: submission.requestedBy }),
        runAs: reporting.runAs,
        status,
        step: run.step,
        steps: submission.steps,
        attempts: run.attempts ?? 0,
        createdAt: Temporal.Instant.fromEpochMilliseconds(submission.created),
        updatedAt,
        ...(finished && { finishedAt: updatedAt }),
        ...(!finished &&
            status !== "pending" &&
            status !== "running" &&
            deadline !== undefined && { wakeAt: Temporal.Instant.fromEpochMilliseconds(deadline) }),
        ...(run.failure && { failure: run.failure }),
    };
    return reporting.storage
        .putInTransaction("WorkflowRun", row)
        .pipe(Effect.mapError((cause) => new RuntimeError({ operation: "workflow.progress", cause })));
};
