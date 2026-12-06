import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, type Scope } from "effect";

export interface CommitOptions {
    readonly message: string;
    /** Author and committer date, as an ISO 8601 timestamp with an offset. */
    readonly date: string;
    /** Files to write before committing, by path relative to the work tree. */
    readonly files?: Readonly<Record<string, string>>;
}

export interface TestRepository {
    /** The work tree. */
    readonly directory: string;
    /** Run `git` in the repository and return its trimmed output. `date` sets both commit dates. */
    readonly run: (
        args: ReadonlyArray<string>,
        options?: { readonly date?: string }
    ) => Effect.Effect<string>;
    /** Write files, stage everything, commit, and return the new commit's id. */
    readonly commit: (options: CommitOptions) => Effect.Effect<string>;
}

const identity = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
};

/**
 * A repository in a temporary directory, on branch `main`, removed when the scope closes.
 * Requires the `git` command. Global and system git configuration are ignored.
 */
export const make: Effect.Effect<TestRepository, never, Scope.Scope> = Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), "effect-git-"))),
        (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
    );
    const run = (args: ReadonlyArray<string>, options: { readonly date?: string } = {}) =>
        Effect.sync(() =>
            execFileSync("git", args, {
                cwd: directory,
                encoding: "utf8",
                env: {
                    ...process.env,
                    ...identity,
                    GIT_CONFIG_GLOBAL: "/dev/null",
                    GIT_CONFIG_NOSYSTEM: "1",
                    ...(options.date
                        ? { GIT_AUTHOR_DATE: options.date, GIT_COMMITTER_DATE: options.date }
                        : {}),
                },
            }).trim()
        );
    yield* run(["init", "--quiet", "--initial-branch=main"]);
    const commit = Effect.fnUntraced(function* (options: CommitOptions) {
        for (const [path, contents] of Object.entries(options.files ?? {})) {
            const file = join(directory, path);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, contents);
        }
        yield* run(["add", "--all"]);
        yield* run(["commit", "--quiet", "--allow-empty", "--message", options.message], {
            date: options.date,
        });
        return yield* run(["rev-parse", "HEAD"]);
    });
    return { directory, run, commit };
});
