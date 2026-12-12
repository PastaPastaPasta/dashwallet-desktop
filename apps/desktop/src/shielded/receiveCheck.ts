// Receive's check for a payment while it shows the Shielded address. The engine reads Platform's
// proved note count and runs a pass only when it moved, so a check of an unchanged pool scans
// nothing and sends no event. One check at a time; after a failure the next waits longer.

/** The wait after a check that answered. */
export const RECEIVE_CHECK_MS = 5_000;
/** The longest wait after failed checks. */
export const RECEIVE_CHECK_MAX_MS = 60_000;

/** The wait before the next check after `failures` failed checks in a row: 5 s, then 10, 20 and
 * 40 s, then 60 s. */
export function receiveCheckDelay(failures: number): number {
  return Math.min(RECEIVE_CHECK_MS * 2 ** Math.max(0, failures), RECEIVE_CHECK_MAX_MS);
}

/** Whether the window is hidden, and a way to hear when it shows again. */
export interface PageVisibility {
  hidden(): boolean;
  onShown(fn: () => void): () => void;
}

const DOCUMENT_VISIBILITY: PageVisibility | null =
  typeof document === "undefined"
    ? null
    : {
        hidden: () => document.visibilityState === "hidden",
        onShown: (fn) => {
          const shown = () => document.visibilityState !== "hidden" && fn();
          document.addEventListener("visibilitychange", shown);
          return () => document.removeEventListener("visibilitychange", shown);
        },
      };

/** Checks at once, then again `receiveCheckDelay` after each check ends, until the returned stop.
 * A check that falls due while the window is hidden waits until it shows. */
export function startReceiveCheck(check: () => Promise<unknown>, page: PageVisibility | null = DOCUMENT_VISIBILITY): () => void {
  let stopped = false;
  let failures = 0;
  let due = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async () => {
    try {
      await check();
      failures = 0;
    } catch {
      failures += 1;
    }
    if (!stopped) timer = setTimeout(fallDue, receiveCheckDelay(failures));
  };
  const fallDue = () => {
    if (page?.hidden()) due = true;
    else void run();
  };
  const unlisten = page?.onShown(() => {
    if (!due || stopped) return;
    due = false;
    void run();
  });
  fallDue();
  return () => {
    stopped = true;
    clearTimeout(timer);
    unlisten?.();
  };
}
