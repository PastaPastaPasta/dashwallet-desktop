// What only a phone shows, for the few places a screen adds something there rather than restyling
// what a window shows: a regular window renders nothing of it, so its layout stays exactly as is.

import type { ReactNode } from "react";
import { useCompact } from "../app/layout";

export function CompactOnly({ children }: { children: ReactNode }) {
  return useCompact() ? children : null;
}
