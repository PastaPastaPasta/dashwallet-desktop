// A detail that a window shows beside its list (a contact's pane) and a phone pushes as a page of
// its own: in a regular window the children render as they are, nothing added; in the compact
// layout they cover the page between the top bar and the tab bar while `open`, the top bar shows
// back and `title`, and back (the button, Android's back, iOS's swipe) runs `onBack`. Closed, a
// phone shows nothing of it: the list is the page.

import type { ReactNode } from "react";
import { useCompact } from "../app/layout";
import { useSubPage } from "../app/navigation";

export function PushedPane({ open, title, onBack, children }: { open: boolean; title: string; onBack: () => void; children: ReactNode }) {
  const compact = useCompact();
  useSubPage(compact && open, title, onBack);
  if (!compact) return children;
  if (!open) return null;
  return (
    <div className="pushed-pane" data-testid="pushed-pane">
      {children}
    </div>
  );
}
