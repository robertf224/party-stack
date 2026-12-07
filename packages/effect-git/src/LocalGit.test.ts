import { tmpdir } from "node:os";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect, Exit, Option } from "effect";
import * as TestRepository from "./testing/index.js";
import { Git, GitError, LocalGit, LocalRepository } from "./index.js";

const withGit = <A, E>(directory: string, effect: Effect.Effect<A, E, Git | LocalRepository>) =>
    Effect.provide(effect, LocalGit.layer({ directory }));

const readHead = Effect.gen(function* () {
    const git = yield* Git;
    return yield* git.head;
});

const reasonOf = <A>(exit: Exit.Exit<A, GitError>) => {
    assert.isTrue(Exit.isFailure(exit));
    const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : Option.none();
    assert.isTrue(Option.isSome(error));
    return Option.getOrThrow(error).reason._tag;
};

/**
 * main: a ── b ──────── m ── d
 *              \       /
 * topic:        c1 ── c2
 */
const history = Effect.gen(function* () {
    const repo = yield* TestRepository.make;
    const a = yield* repo.commit({
        message: "a",
        date: "2026-03-01T10:00:00Z",
        files: { "README.md": "hello\n", "docs/guide.md": "guide\n" },
    });
    const b = yield* repo.commit({ message: "b", date: "2026-03-02T10:00:00Z" });
    yield* repo.run(["switch", "--quiet", "--create", "topic"]);
    const c1 = yield* repo.commit({ message: "c1", date: "2026-03-03T10:00:00Z" });
    const c2 = yield* repo.commit({ message: "c2", date: "2026-03-04T10:00:00Z" });
    yield* repo.run(["switch", "--quiet", "main"]);
    yield* repo.run(["merge", "--quiet", "--no-ff", "--message", "m", "topic"], {
        date: "2026-03-05T10:00:00Z",
    });
    const m = yield* repo.run(["rev-parse", "HEAD"]);
    const d = yield* repo.commit({
        message: "d\n\nbody",
        date: "2026-03-06T10:00:00Z",
        files: { "README.md": "hello again\n" },
    });
    return { repo, a, b, c1, c2, m, d };
});

describe("LocalGit", () => {
    it.effect("resolves revisions and reports absence as None", () =>
        Effect.gen(function* () {
            const { repo, b, d } = yield* history;
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    assert.deepStrictEqual(yield* git.resolve("HEAD"), Option.some(d));
                    assert.deepStrictEqual(yield* git.resolve("main~2"), Option.some(b));
                    assert.deepStrictEqual(yield* git.resolve(d.slice(0, 8)), Option.some(d));
                    assert.deepStrictEqual(yield* git.resolve("does-not-exist"), Option.none());
                    assert.strictEqual(
                        reasonOf(yield* Effect.exit(git.resolve("HEAD^{bogus}"))),
                        "Validation"
                    );
                })
            );
        })
    );

    it.effect("reads HEAD on a branch, detached, and unborn", () =>
        Effect.gen(function* () {
            const { repo, d, b } = yield* history;
            const head = withGit(repo.directory, readHead);
            assert.deepStrictEqual(yield* head, {
                id: Option.some(d),
                referenceName: Option.some("refs/heads/main"),
            });
            yield* repo.run(["switch", "--quiet", "--detach", b]);
            assert.deepStrictEqual(yield* head, { id: Option.some(b), referenceName: Option.none() });

            const empty = yield* TestRepository.make;
            assert.deepStrictEqual(yield* withGit(empty.directory, readHead), {
                id: Option.none(),
                referenceName: Option.some("refs/heads/main"),
            });
        })
    );

    it.effect("reads commits with their times and summary", () =>
        Effect.gen(function* () {
            const { repo, c2, b, m, d } = yield* history;
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    const commit = yield* git.commit("HEAD");
                    assert.strictEqual(commit.id, d);
                    assert.strictEqual(commit.summary, "d");
                    assert.deepStrictEqual(commit.parents, [m]);
                    assert.strictEqual(DateTime.formatIso(commit.committerTime), "2026-03-06T10:00:00.000Z");
                    assert.deepStrictEqual((yield* git.commit(m)).parents, [b, c2]);
                    assert.strictEqual(reasonOf(yield* Effect.exit(git.commit("nope"))), "NotFound");
                })
            );
        })
    );

    it.effect("walks history, following first parents, hiding, and stopping by date", () =>
        Effect.gen(function* () {
            const { repo, a, b, c1, c2, m, d } = yield* history;
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    const ids = (commits: ReadonlyArray<{ readonly id: string }>) => commits.map((c) => c.id);
                    assert.deepStrictEqual(ids(yield* git.log({ from: "HEAD" })), [d, m, c2, c1, b, a]);
                    assert.deepStrictEqual(ids(yield* git.log({ from: "HEAD", firstParent: true })), [
                        d,
                        m,
                        b,
                        a,
                    ]);
                    assert.deepStrictEqual(ids(yield* git.log({ from: "topic", hide: "main~2" })), [c2, c1]);
                    assert.deepStrictEqual(ids(yield* git.log({ from: "HEAD", limit: 2 })), [d, m]);
                    const since = DateTime.makeUnsafe("2026-03-04T00:00:00Z");
                    assert.deepStrictEqual(ids(yield* git.log({ from: "HEAD", since })), [d, m, c2]);
                    assert.deepStrictEqual(ids(yield* git.log({ from: "HEAD", firstParent: true, since })), [
                        d,
                        m,
                    ]);
                    assert.strictEqual(yield* git.countCommits({ from: "HEAD", firstParent: true }), 4);
                    assert.strictEqual(yield* git.countCommits({ from: "HEAD", hide: "topic" }), 2);
                })
            );
        })
    );

    it.effect("finds merge bases and ancestry", () =>
        Effect.gen(function* () {
            const { repo, b, c1, d } = yield* history;
            yield* repo.run(["switch", "--quiet", "--create", "other", b]);
            const e = yield* repo.commit({ message: "e", date: "2026-03-07T10:00:00Z" });
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    assert.deepStrictEqual(yield* git.mergeBase(e, d), Option.some(b));
                    assert.isTrue(yield* git.isAncestor(c1, d));
                    assert.isTrue(yield* git.isAncestor(d, d));
                    assert.isFalse(yield* git.isAncestor(d, c1));
                    assert.isFalse(yield* git.isAncestor(e, d));
                })
            );
        })
    );

    it.effect("reads files at a revision", () =>
        Effect.gen(function* () {
            const { repo, a } = yield* history;
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    const text = (bytes: Option.Option<Uint8Array>) =>
                        Option.map(bytes, (bytes) => new TextDecoder().decode(bytes));
                    assert.deepStrictEqual(
                        text(yield* git.readFile("HEAD", "README.md")),
                        Option.some("hello again\n")
                    );
                    assert.deepStrictEqual(text(yield* git.readFile(a, "README.md")), Option.some("hello\n"));
                    assert.deepStrictEqual(
                        text(yield* git.readFile(a, "docs/guide.md")),
                        Option.some("guide\n")
                    );
                    assert.deepStrictEqual(yield* git.readFile("HEAD", "missing.md"), Option.none());
                    assert.strictEqual(
                        reasonOf(yield* Effect.exit(git.readFile("HEAD", "docs"))),
                        "Validation"
                    );
                })
            );
        })
    );

    it.effect("lists the files that differ between two revisions", () =>
        Effect.gen(function* () {
            const { repo, a, b, c2, m, d } = yield* history;
            yield* repo.run(["mv", "docs/guide.md", "docs/manual.md"]);
            yield* repo.run(["rm", "--quiet", "README.md"]);
            const e = yield* repo.commit({
                message: "e",
                date: "2026-03-07T10:00:00Z",
                files: { "src/deep/new.ts": "export {};\n" },
            });
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    assert.deepStrictEqual(yield* git.changedFiles(a, d), ["README.md"]);
                    // Empty commits and merges change nothing in the tree.
                    assert.deepStrictEqual(yield* git.changedFiles(b, m), []);
                    assert.deepStrictEqual(yield* git.changedFiles(c2, c2), []);
                    // A rename lists both paths; directories themselves are never listed.
                    assert.deepStrictEqual(yield* git.changedFiles(d, e), [
                        "README.md",
                        "docs/guide.md",
                        "docs/manual.md",
                        "src/deep/new.ts",
                    ]);
                    // The trees are compared directly, so the order of revisions does not matter.
                    assert.deepStrictEqual(yield* git.changedFiles(e, d), yield* git.changedFiles(d, e));
                    assert.strictEqual(
                        reasonOf(yield* Effect.exit(git.changedFiles("nope", "HEAD"))),
                        "NotFound"
                    );
                })
            );
        })
    );

    it.effect("follows symbolic references", () =>
        Effect.gen(function* () {
            const { repo, d } = yield* history;
            yield* repo.run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main"]);
            yield* withGit(
                repo.directory,
                Effect.gen(function* () {
                    const git = yield* Git;
                    assert.deepStrictEqual(
                        yield* git.reference("refs/remotes/origin/HEAD"),
                        Option.some({
                            name: "refs/remotes/origin/HEAD",
                            id: Option.some(d),
                            symbolicTarget: Option.some("refs/heads/main"),
                        })
                    );
                    assert.deepStrictEqual(
                        yield* git.reference("main"),
                        Option.some({
                            name: "refs/heads/main",
                            id: Option.some(d),
                            symbolicTarget: Option.none(),
                        })
                    );
                    assert.deepStrictEqual(yield* git.reference("refs/heads/nope"), Option.none());
                })
            );
        })
    );

    it.effect("reports whether the clone is shallow", () =>
        Effect.gen(function* () {
            const { repo } = yield* history;
            const isShallow = (directory: string) =>
                withGit(
                    directory,
                    Git.use((git) => git.isShallow)
                );
            assert.isFalse(yield* isShallow(repo.directory));
            yield* repo.run(["clone", "--quiet", "--depth", "1", `file://${repo.directory}`, "shallow"]);
            assert.isTrue(yield* isShallow(`${repo.directory}/shallow`));
        })
    );

    it.effect("discovers the repository from a subdirectory and reports where it is", () =>
        Effect.gen(function* () {
            const { repo } = yield* history;
            const local = yield* withGit(
                `${repo.directory}/docs`,
                LocalRepository.useSync((local) => local)
            );
            assert.isTrue(Option.isSome(local.workTree));
            assert.isTrue(local.gitDirectory.endsWith(".git"));
        })
    );

    it.effect("fails with NotFound outside a repository, which callers can match by reason", () =>
        Effect.gen(function* () {
            const outside = withGit(tmpdir(), readHead);
            assert.strictEqual(reasonOf(yield* Effect.exit(outside)), "NotFound");
            const recovered = yield* outside.pipe(
                Effect.catchReason("GitError", "NotFound", () => Effect.succeed("no repository"))
            );
            assert.strictEqual(recovered, "no repository");
            const error = yield* Effect.flip(outside);
            assert.instanceOf(error, GitError);
            assert.match(error.message, /^open: /);
        })
    );
});
