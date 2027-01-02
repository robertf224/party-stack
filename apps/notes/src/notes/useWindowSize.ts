import { useState, useTransition } from "react";

/** Increase just this list's limit. A new filter starts with the first page,
 * and React keeps the previous page on screen while acquiring the larger one. */
export function useWindowSize(filter: string, pageSize: number) {
    const [window, setWindow] = useState({ filter, limit: pageSize });
    const [pending, start] = useTransition();
    if (window.filter !== filter) setWindow({ filter, limit: pageSize });
    const limit = window.filter === filter ? window.limit : pageSize;
    return { limit, pending, grow: () => start(() => setWindow({ filter, limit: limit + pageSize })) };
}
