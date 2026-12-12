// Details that open over the screen rather than in place: a row named `label` (and a chevron) that
// opens its children as their own sheet, so opening them moves nothing on the screen under it.

import { useState, type ReactNode } from "react";
import { device } from "../app/device";
import { Chevron } from "./adaptive";
import { Sheet } from "./sheet";

export function DetailsSheet({ label, testId, children, className }: { label: string; testId: string; children: ReactNode; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        className={className ? `details-sheet-row ${className}` : "details-sheet-row"}
        data-testid={testId}
        aria-haspopup="dialog"
        onClick={() => {
          device.haptic("selection");
          setOpen(true);
        }}
      >
        <span className="details-sheet-row-label">{label}</span>
        <Chevron className="details-sheet-row-chevron" />
      </button>
      {open && (
        <Sheet title={label} width="small" testId={`${testId}-sheet`} onClose={() => setOpen(false)}>
          <div className="details-sheet-body">{children}</div>
        </Sheet>
      )}
    </>
  );
}
