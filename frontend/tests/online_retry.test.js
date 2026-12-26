import { renderHook, act } from "@testing-library/react";
import { useOnlineRetry } from "../src/online_retry.js";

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
});
