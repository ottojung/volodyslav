import { renderHook, act } from "@testing-library/react";
import { FIRST_RETRY_MS, LONGEST_RETRY_MS, retryDelay, useOnlineRetry } from "../src/online_retry.js";

describe("useOnlineRetry", () => {
    it("counts each return online while a page waits for vau.place, and only then", () => {
        const { result, rerender } = renderHook(({ waiting }) => useOnlineRetry(waiting), { initialProps: { waiting: false } });
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(result.current).toBe(0);

        rerender({ waiting: true });
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(result.current).toBe(1);

        rerender({ waiting: false });
        act(() => { window.dispatchEvent(new Event("online")); });
        expect(result.current).toBe(1);
    });

    it("asks again on a timer that waits twice as long each time, and when the page is shown again", () => {
        jest.useFakeTimers();
        const { result, unmount } = renderHook(() => useOnlineRetry(true));
        try {
            act(() => { jest.advanceTimersByTime(FIRST_RETRY_MS - 1); });
            expect(result.current).toBe(0);
            act(() => { jest.advanceTimersByTime(1); });
            expect(result.current).toBe(1);
            act(() => { jest.advanceTimersByTime(FIRST_RETRY_MS); });
            expect(result.current).toBe(1);
            act(() => { jest.advanceTimersByTime(FIRST_RETRY_MS); });
            expect(result.current).toBe(2);
            act(() => { document.dispatchEvent(new Event("visibilitychange")); });
            expect(result.current).toBe(3);
        } finally {
            unmount();
            jest.useRealTimers();
        }
        expect(retryDelay(0)).toBe(FIRST_RETRY_MS);
        expect(retryDelay(100)).toBe(LONGEST_RETRY_MS);
    });
});
