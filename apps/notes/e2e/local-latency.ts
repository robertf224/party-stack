import { onListCommit, visibleNoteIds } from "./inspect-tab";

type Timing = {
    start: number;
    id?: string;
    handler?: number;
    listCommit?: number;
    mounted?: number;
    focus?: number;
    paint?: number;
};
export function recordNewNotes() {
    const records: Timing[] = [];
    const current = () => records.at(-1);
    let previous = visibleNoteIds();
    const stop = onListCommit((rows) => {
        const timing = current();
        if (!timing || timing.listCommit !== undefined) return;
        const id = rows.find((key) => !previous.has(key));
        if (id === undefined) return;
        timing.id ??= id;
        if (timing.id === id) timing.listCommit = performance.now() - timing.start;
    });
    const starts = (event: MouseEvent) => {
        if ((event.target as Element).closest('[role="menuitem"]')?.textContent?.trim() === "Note") {
            previous = visibleNoteIds();
            records.push({ start: performance.now() });
        }
    };
    const ends = (event: MouseEvent) => {
        if ((event.target as Element).closest('[role="menuitem"]')?.textContent?.trim() === "Note") {
            const timing = current();
            if (timing) timing.handler = performance.now() - timing.start;
        }
    };
    const focus = (event: FocusEvent) => {
        const target = event.target as Element;
        const timing = current();
        if (timing && target.getAttribute("aria-label") === "Note content") {
            const id = target.closest<HTMLElement>(".note-page")?.dataset.noteId;
            if (id && !previous.has(id)) timing.id ??= id;
        }
        if (
            !timing ||
            target.getAttribute("aria-label") !== "Note content" ||
            target.closest<HTMLElement>(".note-page")?.dataset.noteId !== timing.id ||
            timing.focus !== undefined
        )
            return;
        timing.focus = performance.now() - timing.start;
        requestAnimationFrame(() => {
            timing.paint = performance.now() - timing.start;
        });
    };
    const observer = new MutationObserver(() => {
        const timing = current();
        if (!timing || timing.mounted !== undefined) return;
        for (const editor of document.querySelectorAll<HTMLElement>(".note-page[data-note-id]")) {
            const id = editor.dataset.noteId;
            if (id && !previous.has(id)) timing.id ??= id;
        }
        if (!timing.id) return;
        if (document.querySelector(`.note-page[data-note-id="${timing.id}"] [aria-label="Note content"]`))
            timing.mounted = performance.now() - timing.start;
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("click", starts, true);
    document.addEventListener("click", ends);
    document.addEventListener("focusin", focus, true);
    return {
        records,
        stop() {
            stop();
            observer.disconnect();
            document.removeEventListener("click", starts, true);
            document.removeEventListener("click", ends);
            document.removeEventListener("focusin", focus, true);
        },
    };
}

/** Observe cached navigation without changing the application's query path. */
export function recordKeyboardNavigation() {
    const records: { id: string; start: number; ready?: number; keptListFocus?: boolean }[] = [];
    const check = () => {
        const current = records.at(-1);
        if (!current || current.ready !== undefined) return;
        if (!document.querySelector(`.note-page[data-note-id="${current.id}"] [aria-label="Note content"]`))
            return;
        current.ready = performance.now() - current.start;
        current.keptListFocus = !!document.activeElement?.closest(".note-preview");
    };
    const keydown = (event: KeyboardEvent) => {
        if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
        const row = (event.target as HTMLElement).closest(".note-preview");
        const list = row?.closest('[role="listbox"]');
        if (!list) return;
        const rows = [...list.querySelectorAll<HTMLElement>(".note-preview")];
        const index = rows.indexOf(row as HTMLElement);
        const next =
            rows[Math.max(0, Math.min(rows.length - 1, index + (event.key === "ArrowDown" ? 1 : -1)))];
        if (!next?.dataset.noteId) return;
        records.push({ id: next.dataset.noteId, start: performance.now() });
        queueMicrotask(check);
    };
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    document.addEventListener("keydown", keydown, true);
    return {
        records,
        stop() {
            observer.disconnect();
            document.removeEventListener("keydown", keydown, true);
        },
    };
}
