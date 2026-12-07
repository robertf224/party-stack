import { DateTime } from "effect";

export interface Position {
    /** The calendar date as an integer, such as 20261206. */
    readonly date: number;
    /** How many earlier mainline commits share that date. */
    readonly index: number;
}

/**
 * Release positions for a mainline's first-parent history, given oldest first.
 *
 * Each commit is dated by the latest committer time up to and including it, so a commit
 * with a skewed or rewritten timestamp can never sort before its parent. Positions
 * therefore strictly increase along the chain.
 */
export const positions = (
    committerTimes: ReadonlyArray<DateTime.DateTime>,
    timeZone: DateTime.TimeZone
): Array<Position> => {
    const result: Array<Position> = [];
    let latest = Number.NEGATIVE_INFINITY;
    for (const time of committerTimes) {
        latest = Math.max(latest, DateTime.toEpochMillis(time));
        const parts = DateTime.toParts(DateTime.makeZonedUnsafe(latest, { timeZone }));
        const date = parts.year * 10_000 + parts.month * 100 + parts.day;
        const previous = result.at(-1);
        result.push({ date, index: previous?.date === date ? previous.index + 1 : 0 });
    }
    return result;
};
