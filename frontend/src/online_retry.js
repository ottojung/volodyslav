import { useEffect, useRef, useState } from "react";

/** The first wait before asking again, while nothing else says to. */
export const FIRST_RETRY_MS = 5 * 1000;
/** The longest wait between two asks. */
export const LONGEST_RETRY_MS = 5 * 60 * 1000;

/**
 * How long to wait before ask number `tries` (0 for the first).
 * @param {number} tries
 * @returns {number}
 */
export function retryDelay(tries) {
    return Math.min(FIRST_RETRY_MS * 2 ** Math.min(tries, 20), LONGEST_RETRY_MS);
}

/**
 * A count that goes up while `waiting` is true, for a page that shows data the server
 * keeps on vau.place only: an effect that lists the count among its dependencies asks
 * again. It goes up when the browser comes back online, when the page becomes visible
 * again, and on a timer, first after 5 seconds and then twice as long each time, up to
 * 5 minutes, because vau.place can also be unreachable while the browser counts itself
 * online. The waits grow until `settled` is true (by default, until `waiting` is false),
 * so a caller that stops waiting only while it asks again keeps its waits growing.
 * @param {boolean} waiting
 * @param {boolean} [settled] - Whether what was waited for arrived.
 * @returns {number}
 */
export function useOnlineRetry(waiting, settled = !waiting) {
    const [attempt, setAttempt] = useState(0);
    const tries = useRef(0);
    useEffect(() => {
        if (settled) tries.current = 0;
    }, [settled]);
    useEffect(() => {
        if (!waiting) return undefined;
        const retry = () => setAttempt((count) => count + 1);
        const fresh = () => {
            tries.current = 0;
            retry();
        };
        const onVisible = () => { if (document.visibilityState === "visible") fresh(); };
        /** @type {ReturnType<typeof setTimeout> | undefined} */
        let timer = undefined;
        const schedule = () => {
            timer = setTimeout(() => {
                tries.current += 1;
                retry();
                schedule();
            }, retryDelay(tries.current));
        };
        schedule();
        window.addEventListener("online", fresh);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            clearTimeout(timer);
            window.removeEventListener("online", fresh);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [waiting]);
    return attempt;
}
