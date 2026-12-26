import { useEffect, useState } from "react";

/**
 * A count that goes up each time the browser comes back online while `waiting` is true,
 * for a page that shows data the server keeps on vau.place only: an effect that lists the
 * count among its dependencies asks again once vau.place can be reached.
 * @param {boolean} waiting
 * @returns {number}
 */
export function useOnlineRetry(waiting) {
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!waiting) return undefined;
        const retry = () => setAttempt((count) => count + 1);
        window.addEventListener("online", retry);
        return () => window.removeEventListener("online", retry);
    }, [waiting]);
    return attempt;
}
