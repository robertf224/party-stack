import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { AffectedError } from "./Affected.js";

const Package = Schema.Struct({
    name: Schema.String,
    /** Workspace packages it depends on, by directory. */
    dependencies: Schema.optional(Schema.Array(Schema.String)),
    devDependencies: Schema.optional(Schema.Array(Schema.String)),
});

const Task = Schema.Struct({ package: Schema.String, name: Schema.String });

/**
 * The parts of Vite+'s task graph, as `vp run --json` prints it, that selection needs: packages by
 * directory relative to the workspace root (`.` for the root), with their workspace dependencies,
 * and tasks keyed `<directory>#<task>`.
 */
export const TaskGraph = Schema.Struct({
    packages: Schema.Record(Schema.String, Package),
    tasks: Schema.Record(Schema.String, Task),
});
export type TaskGraph = typeof TaskGraph.Type;

/** Read the workspace's task graph from Vite+, run in the workspace root. */
export const read = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner
        .string(ChildProcess.make("vp", ["run", "--json"]))
        .pipe(Effect.mapError((error) => new AffectedError({ message: `vp run --json: ${error.message}` })));
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(TaskGraph))(output).pipe(
        Effect.mapError(
            (error) => new AffectedError({ message: `Could not read Vite+'s task graph: ${error.message}` })
        )
    );
});

/**
 * The packages in `directories` and every package that depends on one of them, transitively, through
 * dependencies or devDependencies, in Vite+'s own package graph. The workspace root is left out: it
 * is the workspace, not a package a task should run in.
 */
export const withDependents = (graph: TaskGraph, directories: Iterable<string>): ReadonlySet<string> => {
    const dependents = new Map<string, Array<string>>();
    for (const [directory, pkg] of Object.entries(graph.packages)) {
        for (const dependency of [...(pkg.dependencies ?? []), ...(pkg.devDependencies ?? [])]) {
            dependents.set(dependency, [...(dependents.get(dependency) ?? []), directory]);
        }
    }
    const reached = new Set<string>();
    const pending = [...directories];
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
        if (reached.has(directory)) continue;
        reached.add(directory);
        pending.push(...(dependents.get(directory) ?? []));
    }
    reached.delete(".");
    return reached;
};

/** The packages among `directories` that define `task`, by name, sorted. */
export const withTask = (graph: TaskGraph, directories: Iterable<string>, task: string): Array<string> =>
    [...directories]
        .filter((directory) => `${directory}#${task}` in graph.tasks)
        .flatMap((directory) => {
            const pkg = graph.packages[directory];
            return pkg === undefined ? [] : [pkg.name];
        })
        .sort();

/** Package names for directories, sorted. */
export const names = (graph: TaskGraph, directories: Iterable<string>): Array<string> =>
    [...directories]
        .flatMap((directory) => {
            const pkg = graph.packages[directory];
            return pkg === undefined ? [] : [pkg.name];
        })
        .sort();
