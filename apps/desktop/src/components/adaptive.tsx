// Small adaptive pieces for the phone layout, so screens state what changes on a phone once,
// declaratively, instead of branching on the layout themselves.
//
//   <FoldOnPhone title="From" value={<>Dash wallet</>} testId="pay-from-fold">…</FoldOnPhone>
//     In a window: its children, in place, exactly as before. On a phone: one row (title, value,
//     chevron) that opens its children in a bottom sheet. Children may be a function of `close`,
//     for a pick that ends the choice.
//   <CompactOnly>…</CompactOnly>
//     Only in the compact layout: an affordance it adds (Paste beside a field, Share). A regular
//     window renders nothing of it, so its layout stays exactly as is.

import { useState, type ReactNode } from "react";
import { device } from "../app/device";
import { useCompact } from "../app/layout";
import { Sheet } from "./sheet";

export function CompactOnly({ children }: { children: ReactNode }) {
  return useCompact() ? children : null;
}

export function FoldOnPhone({
  title,
  value,
  note,
  testId,
  disabled = false,
  children,
}: {
  title: string;
  /** What is chosen now, on the row's end. */
  value?: ReactNode;
  /** A line under the row's title (what the options hold). */
  note?: ReactNode;
  testId: string;
  disabled?: boolean;
  /** Or a function of `close`, for a child that ends the choice. */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const compact = useCompact();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const body = typeof children === "function" ? children(close) : children;
  if (!compact) return <>{body}</>;
  return (
    <>
      <button
        type="button"
        className="fold-row"
        data-testid={testId}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => {
          device.haptic("selection");
          setOpen(true);
        }}
      >
        <span className="fold-row-text">
          <span className="fold-row-title">{title}</span>
          {note && <span className="fold-row-note">{note}</span>}
        </span>
        {value && <span className="fold-row-value">{value}</span>}
        <svg className="fold-row-chevron" viewBox="0 0 20 20" aria-hidden="true">
          <path d="m7.5 4 6 6-6 6" />
        </svg>
      </button>
      {open && (
        <Sheet title={title} width="small" testId={`${testId}-sheet`} onClose={close}>
          <div className="fold-sheet">{body}</div>
        </Sheet>
      )}
    </>
  );
}
