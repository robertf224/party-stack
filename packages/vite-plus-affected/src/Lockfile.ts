import { type LockfileObject, readWantedLockfile } from "@pnpm/lockfile.fs";
import { lockfileWalker, type LockfileWalkerStep } from "@pnpm/lockfile.walker";
import { Effect, Schema } from "effect";
import { CliError } from "effect/cli";

type ProjectId = Parameters<typeof lockfileWalker>[1][number];

/** A lockfile could not be read. */
export class LockfileError extends Schema.TaggedError<LockfileError>()("LockfileError", {
    message: Schema.String,
}) {
    // The command line prints this instead of a stack trace.
    override get [CliError.userMessage]() {
        return this.message;
    }
}

/** The `pnpm-lock.yaml` in `directory`, read with pnpm's own reader. None when there is none. */
export const read = (directory: string) =>
    Effect.tryPromise({
        try: () => readWantedLockfile(directory, { ignoreIncompatible: false }),
        catch: (cause) =>
            new LockfileError({
                message: `Could not read ${directory}/pnpm-lock.yaml: ${cause instanceof Error ? cause.message : String(cause)}`,
            }),
    });

/**
 * What a project installs: every package its dependencies resolve to, transitively, each with its
 * resolution, plus its links to other workspace projects. A dependency path names a version, its
 * resolved peers and any patch, so a change to any of them changes the set.
 */
const installs = (lockfile: LockfileObject, project: string): ReadonlySet<string> => {
    const entries = new Set<string>();
    // pnpm's walker visits each package once per walker, so each project gets its own.
    const pending: Array<LockfileWalkerStep> = [lockfileWalker(lockfile, [project as ProjectId]).step];
    for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
        for (const link of step.links) entries.add(link);
        for (const dependency of step.dependencies) {
            entries.add(`${dependency.depPath} ${JSON.stringify(dependency.pkgSnapshot.resolution)}`);
            pending.push(dependency.next());
        }
    }
    return entries;
};

/**
 * The projects, by lockfile importer id (a directory relative to the workspace root, `.` for the root
 * itself), whose installed dependencies differ between two lockfiles. Projects added or removed count.
 */
export const changedProjects = (before: LockfileObject, after: LockfileObject): Array<string> => {
    const projects = new Set([...Object.keys(before.importers), ...Object.keys(after.importers)]);
    return [...projects]
        .filter((project) => {
            if (!(project in before.importers) || !(project in after.importers)) return true;
            const previous = installs(before, project);
            const current = installs(after, project);
            return previous.size !== current.size || [...current].some((entry) => !previous.has(entry));
        })
        .sort();
};
