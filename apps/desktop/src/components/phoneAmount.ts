// A phone's short amount, for figures a sheet repeats in full a tap away: `Display.brief` with the unit,
// and whether it dropped digits. `null` in a window, which shows every amount exactly.

import { useContext, useMemo } from "react";
import { LaunchContext } from "../app/launch";
import { useCompact } from "../app/layout";
import { useUi } from "../app/ui";
import { display } from "../format/display";

export type PhoneAmount = (duffs: number) => { text: string; exact: boolean };

export function usePhoneAmount(): PhoneAmount | null {
  const compact = useCompact();
  const network = useContext(LaunchContext)?.network ?? null;
  const unit = useUi((s) => s.prefs.unit);
  const decimalDigits = useUi((s) => s.prefs.decimalDigits);
  const discreet = useUi((s) => s.discreet);
  return useMemo(() => {
    if (!compact || !network) return null;
    const shown = display({ unit, decimalDigits }, network, true);
    return (duffs: number) => {
      if (discreet) return { text: shown.masked(), exact: true };
      const short = shown.brief(duffs);
      return { text: `${short} ${shown.name}`, exact: short === shown.exact(duffs) };
    };
  }, [compact, network, unit, decimalDigits, discreet]);
}
