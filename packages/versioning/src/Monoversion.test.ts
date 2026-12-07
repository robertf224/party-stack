import { assert, describe, it } from "@effect/vitest";
import { Git, type GitError, LocalGit } from "@party-stack/effect-git";
import * as TestRepository from "@party-stack/effect-git/testing";
import { Array as Arr, Effect, Exit, SemVer } from "effect";
import { Monoversion } from "./index.js";

const versionAt = (
    repo: TestRepository.TestRepository,
    options: Partial<Monoversion.Options> = {}
): Effect.Effect<string, GitError | Monoversion.VersioningError> =>
    Monoversion.make({ major: 1, mainline: "main", ...options }).pipe(
        Effect.map(SemVer.format),
        Effect.provide(LocalGit.layer({ directory: repo.directory }))
    );

const versionOf = (repo: TestRepository.TestRepository, options: Partial<Monoversion.Options> = {}) =>
    Monoversion.make({ major: 1, mainline: "main", ...options }).pipe(
        Effect.provide(LocalGit.layer({ directory: repo.directory }))
    );

describe("Monoversion", () => {
    it.effect("numbers mainline commits by date, through a new year", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            const dates = [
                "2026-12-30T09:00:00Z",
                "2026-12-31T09:00:00Z",
                "2026-12-31T18:00:00Z",
                "2027-01-01T08:00:00Z",
                "2027-01-04T08:00:00Z",
            ];
            const versions: Array<string> = [];
            for (const [index, date] of dates.entries()) {
                const id = yield* repo.commit({ message: `commit ${index}`, date });
                versions.push(yield* versionAt(repo, { revision: id }));
            }
            assert.deepStrictEqual(versions, [
                "1.20261230.0",
                "1.20261231.0",
                "1.20261231.1",
                "1.20270101.0",
                "1.20270104.0",
            ]);
            // Later commits don't change an earlier commit's version.
            const first = yield* repo.run(["rev-list", "--max-parents=0", "HEAD"]);
            assert.strictEqual(yield* versionAt(repo, { revision: first }), "1.20261230.0");
            assert.strictEqual(yield* versionAt(repo, { major: 3 }), "3.20270104.0");
        })
    );

    it.effect("dates commits in the given time zone", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "late", date: "2026-12-07T02:00:00Z" });
            assert.strictEqual(yield* versionAt(repo), "1.20261207.0");
            assert.strictEqual(yield* versionAt(repo, { timeZone: "America/New_York" }), "1.20261206.0");
        })
    );

    it.effect("gives branches and merge commits prereleases between mainline versions", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            const b = yield* repo.commit({ message: "b", date: "2026-12-06T10:00:00Z" });
            yield* repo.run(["switch", "--quiet", "--create", "topic"]);
            yield* repo.commit({ message: "c1", date: "2026-12-06T11:00:00Z" });
            const c2 = yield* repo.commit({ message: "c2", date: "2026-12-06T12:00:00Z" });
            const branch = yield* versionOf(repo, { revision: c2 });
            assert.strictEqual(SemVer.format(branch), `1.20261206.2-rc.2.g${c2.slice(0, 8)}`);

            // A pull request's merge commit, as CI checks it out: main plus the branch.
            yield* repo.run(["switch", "--quiet", "--detach", b]);
            yield* repo.run(["merge", "--quiet", "--no-ff", "--message", "merge", "topic"], {
                date: "2026-12-06T13:00:00Z",
            });
            const merge = yield* repo.run(["rev-parse", "HEAD"]);
            const preview = yield* versionOf(repo);
            assert.strictEqual(SemVer.format(preview), `1.20261206.2-rc.3.g${merge.slice(0, 8)}`);

            // Main moves on before the branch merges.
            yield* repo.run(["switch", "--quiet", "main"]);
            const d = yield* repo.commit({ message: "d", date: "2026-12-06T14:00:00Z" });
            assert.strictEqual(
                yield* versionAt(repo, { revision: c2 }),
                `1.20261206.2-rc.2.g${c2.slice(0, 8)}`
            );
            const next = yield* versionOf(repo, { revision: d });
            const base = yield* versionOf(repo, { revision: b });
            const ordered = [base, branch, preview, next];
            assert.deepStrictEqual(Arr.sort([...ordered].reverse(), SemVer.Order), ordered);
        })
    );

    it.effect("versions a merged branch's commit after the mainline commit it was based on", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            yield* repo.run(["switch", "--quiet", "--create", "topic"]);
            const c = yield* repo.commit({ message: "c", date: "2026-12-06T10:00:00Z" });
            yield* repo.run(["switch", "--quiet", "main"]);
            yield* repo.commit({ message: "b", date: "2026-12-06T11:00:00Z" });
            yield* repo.run(["merge", "--quiet", "--no-ff", "--message", "merge", "topic"], {
                date: "2026-12-06T12:00:00Z",
            });
            assert.strictEqual(yield* versionAt(repo), "1.20261206.2");
            assert.strictEqual(
                yield* versionAt(repo, { revision: c }),
                `1.20261206.1-rc.0.g${c.slice(0, 8)}`
            );
        })
    );

    it.effect("keeps increasing when a mainline commit's time is older than its parent's", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-07T10:00:00Z" });
            yield* repo.commit({
                message: "rebased onto main with its old date",
                date: "2026-12-05T10:00:00Z",
            });
            assert.strictEqual(yield* versionAt(repo), "1.20261207.1");
        })
    );

    it.effect("defaults the mainline to the branch origin/HEAD points at", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            const a = yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            yield* repo.run(["update-ref", "refs/remotes/origin/trunk", a]);
            yield* repo.run(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
            yield* repo.commit({ message: "local", date: "2026-12-06T10:00:00Z" });
            const version = yield* Monoversion.make({ major: 1 }).pipe(
                Effect.provide(LocalGit.layer({ directory: repo.directory }))
            );
            assert.isTrue(SemVer.isPrerelease(version));
            assert.strictEqual(SemVer.format(version).split("-")[0], "1.20261206.1");
        })
    );

    it.effect("fails clearly when the mainline or options are wrong", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            const missing = yield* Effect.flip(versionAt(repo, { mainline: "origin/main" }));
            assert.strictEqual(missing._tag, "GitError");
            assert.isTrue(missing._tag === "GitError" && missing.reason._tag === "NotFound");

            const badZone = yield* Effect.exit(versionAt(repo, { timeZone: "Mars/Olympus" }));
            assert.isTrue(Exit.isFailure(badZone));
            const badMajor = yield* Effect.flip(versionAt(repo, { major: 1.5 }));
            assert.strictEqual(badMajor._tag, "VersioningError");
        })
    );

    it.effect("refuses a shallow clone, whose counts would be wrong", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            yield* repo.commit({ message: "b", date: "2026-12-06T10:00:00Z" });
            yield* repo.run(["clone", "--quiet", "--depth", "1", `file://${repo.directory}`, "shallow"]);
            const error = yield* Effect.flip(
                Monoversion.make({ major: 1, mainline: "origin/main" }).pipe(
                    Effect.provide(LocalGit.layer({ directory: `${repo.directory}/shallow` }))
                )
            );
            assert.strictEqual(error._tag, "VersioningError");
            assert.match(error.message, /shallow clone/);
        })
    );

    it.effect("only needs the Git service, so any layer can provide history", () =>
        Effect.gen(function* () {
            const repo = yield* TestRepository.make;
            yield* repo.commit({ message: "a", date: "2026-12-06T09:00:00Z" });
            const program: Effect.Effect<SemVer.SemVer, GitError | Monoversion.VersioningError, Git> =
                Monoversion.make({
                    major: 1,
                    mainline: "main",
                });
            const version = yield* program.pipe(
                Effect.provide(LocalGit.layer({ directory: repo.directory }))
            );
            assert.strictEqual(SemVer.format(version), "1.20261206.0");
        })
    );
});
