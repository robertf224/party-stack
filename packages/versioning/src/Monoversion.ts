import { Git, type GitError } from "@party-stack/effect-git";
import { DateTime, Effect, Option, Schema } from "effect";
import { type Position, positions } from "./internal/mainline.js";
import { Version } from "./Version.js";

export class VersioningError extends Schema.TaggedError<VersioningError>()("VersioningError", {
    message: Schema.String,
}) {}

export interface Options {
    /**
     * The major version, bumped by hand for breaking changes. Dates live in the minor version,
     * so a new year never changes it.
     */
    readonly major: number;
    /**
     * The branch whose first-parent history gets release versions. Defaults to the branch
     * `origin/HEAD` points at, else `origin/main`. CI checkouts need its full history.
     */
    readonly mainline?: string;
    /** The revision to version. Defaults to `HEAD`. */
    readonly revision?: string;
    /** The IANA time zone that decides a commit's date. Defaults to UTC. */
    readonly timeZone?: string;
}

const defaultMainline = Effect.gen(function* () {
    const git = yield* Git;
    const remoteHead = yield* git.reference("refs/remotes/origin/HEAD");
    return Option.getOrElse(
        Option.flatMap(remoteHead, (reference) => reference.symbolicTarget),
        () => "refs/remotes/origin/main"
    );
});

/**
 * One version line for a whole repository, computed from git history alone.
 *
 * A commit on the mainline's first-parent history gets `MAJOR.YYYYMMDD.N`, where N counts
 * the earlier mainline commits that day: `1.20261206.0`, `1.20261206.1`, `1.20261207.0`.
 * Versions strictly increase along the mainline, even when commit times are skewed.
 *
 * Any other commit, such as a pull request's merge commit or a branch, gets a prerelease of
 * the next version after the mainline commit it builds on:
 * `1.20261206.2-rc.K.gSHA`, where K counts its commits that are not on the mainline and SHA
 * is its abbreviated id. It sorts after that mainline commit and before the next one.
 */
export const make = Effect.fnUntraced(function* (
    options: Options
): Effect.fn.Return<Version, GitError | VersioningError, Git> {
    if (!Number.isInteger(options.major) || options.major < 0) {
        return yield* new VersioningError({
            message: `Major version must be a non-negative integer: ${options.major}`,
        });
    }
    const timeZone = DateTime.zoneMakeNamed(options.timeZone ?? "UTC");
    if (Option.isNone(timeZone)) {
        return yield* new VersioningError({ message: `Unknown time zone: ${options.timeZone}` });
    }
    const git = yield* Git;
    // A shallow clone hides older commits, so counts would restart and versions could repeat.
    if (yield* git.isShallow) {
        return yield* new VersioningError({
            message:
                "The repository is a shallow clone, so its history is incomplete. Fetch full history, such as actions/checkout with fetch-depth: 0.",
        });
    }
    const mainline = options.mainline ?? (yield* defaultMainline);

    // Newest first. The whole chain is walked so that skewed timestamps are clamped consistently.
    const chain = yield* git.log({ from: mainline, firstParent: true });
    const oldestFirst = [...chain].reverse();
    const byId = new Map<string, Position>();
    positions(
        oldestFirst.map((commit) => commit.committerTime),
        timeZone.value
    ).forEach((position, index) => byId.set(oldestFirst[index]!.id, position));
    const release = (position: Position, prerelease: Version["prerelease"] = []) =>
        new Version({ major: options.major, minor: position.date, patch: position.index, prerelease });

    const target = yield* git.commit(options.revision ?? "HEAD");
    const onMainline = byId.get(target.id);
    if (onMainline) return release(onMainline);

    const tip = chain[0];
    if (tip === undefined) {
        return yield* new VersioningError({ message: `Mainline ${mainline} has no commits` });
    }
    // Usually the merge base is on the mainline. When it is not, as for a commit from a branch
    // that was merged in, fall back to the latest mainline commit among the target's ancestors.
    const mergeBase = yield* git.mergeBase(target.id, tip.id);
    let base = Option.flatMap(mergeBase, (id) => Option.fromNullishOr(byId.get(id)));
    if (Option.isNone(base)) {
        const ancestors = yield* git.log({ from: target.id });
        for (const ancestor of ancestors) {
            const position = byId.get(ancestor.id);
            if (
                position &&
                (Option.isNone(base) ||
                    position.date > base.value.date ||
                    (position.date === base.value.date && position.index > base.value.index))
            ) {
                base = Option.some(position);
            }
        }
    }
    if (Option.isNone(base)) {
        return yield* new VersioningError({
            message: `${target.id} shares no history with mainline ${mainline}`,
        });
    }
    const unmerged = yield* git.countCommits({ from: target.id, hide: tip.id });
    return release({ date: base.value.date, index: base.value.index + 1 }, [
        "rc",
        unmerged,
        `g${target.id.slice(0, 8)}`,
    ]);
});
