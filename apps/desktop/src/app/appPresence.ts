// Whether the user left the app: the one seam a phone's Auto-Lock reads. Today it is the page's
// visibility. A surface of our own that the OS draws over the app (the share sheet, the scanner,
// a photo or file picker) is not leaving, even where the OS hides the page under it. The native
// shell keeps its own clock for the time in the background (dw-app shell/mobile.rs).

type Page = Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">;

let open = 0;
let untilReturn = false;

/** Runs `show`, a surface of ours the OS draws over the app; hiding the page meanwhile is not leaving. */
export async function overOwnSurface<T>(show: () => Promise<T>): Promise<T> {
  open++;
  try {
    return await show();
  } finally {
    open--;
  }
}

/** A surface of ours with no end to wait on (a file input's picker): hiding the page is not
 * leaving until the app is back in front, or the user touches it again. */
export function ownSurfaceUntilReturn() {
  untilReturn = true;
}

const back = () => void (untilReturn = false);

/** `onLeave` when the user leaves the app, `onReturn` when they come back to it after one. */
export function watchAppPresence(page: Page | null, target: EventTarget | null, handlers: { onLeave: () => void; onReturn: () => void }): () => void {
  let away = false;
  const changed = () => {
    if (page?.visibilityState === "hidden") {
      if (away || open > 0 || untilReturn) return;
      away = true;
      handlers.onLeave();
      return;
    }
    untilReturn = false;
    if (!away) return;
    away = false;
    handlers.onReturn();
  };
  page?.addEventListener("visibilitychange", changed);
  target?.addEventListener("pointerdown", back, { capture: true, passive: true });
  return () => {
    page?.removeEventListener("visibilitychange", changed);
    target?.removeEventListener("pointerdown", back, { capture: true });
  };
}
