import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RECEIVE_CHECK_MAX_MS, RECEIVE_CHECK_MS, receiveCheckDelay, startReceiveCheck } from "./receiveCheck";

/** A check whose answers the test settles one at a time. */
function scripted() {
  const pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
  const check = vi.fn(() => new Promise<void>((resolve, reject) => pending.push({ resolve, reject })));
  const settle = async (ok: boolean) => {
    const next = pending.shift();
    if (!next) throw new Error("no check in flight");
    if (ok) next.resolve();
    else next.reject(new Error("platform.unavailable"));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { check, settle, inFlight: () => pending.length };
}

describe("Receive's Shielded check", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("backs off 5, 10, 20, 40, then 60 s at most", () => {
    expect([0, 1, 2, 3, 4, 5, 20].map(receiveCheckDelay)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    expect(receiveCheckDelay(0)).toBe(RECEIVE_CHECK_MS);
    expect(receiveCheckDelay(99)).toBe(RECEIVE_CHECK_MAX_MS);
  });

  it("checks at once, then every 5 s after each answer, one at a time", async () => {
    const { check, settle, inFlight } = scripted();
    const stop = startReceiveCheck(check);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(check).toHaveBeenCalledTimes(1);
    expect(inFlight()).toBe(1);
    await settle(true);
    await vi.advanceTimersByTimeAsync(RECEIVE_CHECK_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    stop();
  });

  it("waits longer after each failure and returns to 5 s after a success", async () => {
    const { check, settle } = scripted();
    const stop = startReceiveCheck(check);
    const waits: number[] = [];
    const next = async (ok: boolean) => {
      const calls = check.mock.calls.length;
      await settle(ok);
      let waited = 0;
      while (check.mock.calls.length === calls) {
        await vi.advanceTimersByTimeAsync(1_000);
        waited += 1_000;
      }
      waits.push(waited);
    };
    for (const ok of [false, false, false, false, false, true, true]) await next(ok);
    expect(waits).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 5_000, 5_000]);
    stop();
  });

  it("waits while the window is hidden and checks once it shows", async () => {
    const { check, settle } = scripted();
    let hidden = true;
    const shown = new Set<() => void>();
    const page = { hidden: () => hidden, onShown: (fn: () => void) => (shown.add(fn), () => shown.delete(fn)) };
    const show = () => {
      hidden = false;
      for (const fn of shown) fn();
    };
    const stop = startReceiveCheck(check, page);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).not.toHaveBeenCalled();
    show();
    expect(check).toHaveBeenCalledTimes(1);
    await settle(true);
    hidden = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(check).toHaveBeenCalledTimes(1);
    show();
    show();
    expect(check).toHaveBeenCalledTimes(2);
    stop();
    expect(shown.size).toBe(0);
  });

  it("stops: no check after the stop, even when one in flight answers later", async () => {
    const { check, settle } = scripted();
    const stop = startReceiveCheck(check);
    await settle(true);
    stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(check).toHaveBeenCalledTimes(1);

    const late = scripted();
    const stopLate = startReceiveCheck(late.check);
    stopLate();
    await late.settle(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(late.check).toHaveBeenCalledTimes(1);
  });
});
