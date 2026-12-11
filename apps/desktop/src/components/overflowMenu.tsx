// A page's secondary actions on a phone: one "More" button in the page header that opens a sheet
// listing them. A window shows those actions as its own buttons and never this one (it carries
// `compact-only`), so the page renders both and the layout picks.

import { useState } from "react";
import { device } from "../app/device";
import { useT } from "../i18n";
import { Sheet } from "./sheet";

export interface OverflowItem {
  label: string;
  onSelect: () => void;
  testId: string;
  disabled?: boolean;
  /** Why the item is off, shown under it. */
  hint?: string | null;
}

export function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className="overflow-icon">
      <circle cx="5.5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="18.5" cy="12" r="1.7" />
    </svg>
  );
}

export function OverflowMenu({ title, items, testId }: { title: string; items: OverflowItem[]; testId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="compact-only overflow-button" aria-label={t("components.overflow.more")} aria-haspopup="dialog" data-testid={testId} onClick={() => setOpen(true)}>
        <MoreIcon />
      </button>
      {open && (
        <Sheet title={title} width="small" testId={`${testId}-sheet`} onClose={() => setOpen(false)}>
          <ul className="overflow-list" role="list">
            {items.map((item) => (
              <li key={item.testId}>
                <button
                  type="button"
                  className="overflow-row"
                  disabled={item.disabled}
                  data-testid={item.testId}
                  onClick={() => {
                    device.haptic("selection");
                    setOpen(false);
                    item.onSelect();
                  }}
                >
                  <span className="overflow-row-label">{item.label}</span>
                  {item.disabled && item.hint && <span className="overflow-row-hint">{item.hint}</span>}
                </button>
              </li>
            ))}
          </ul>
        </Sheet>
      )}
    </>
  );
}
