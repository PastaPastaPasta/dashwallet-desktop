// "Advanced" options under a step. On a phone they open in a sheet from a quiet link, so nothing on
// the step moves (owner rule: no layout shift); the desktop keeps its disclosure as it was.

import { useState, type ReactNode } from "react";
import { useCompact } from "../app/layout";
import { ActionOnPhone } from "./adaptive";
import { VectorIcon, type VectorName } from "./icons/vector";
import { Sheet } from "./sheet";

export function AdvancedDisclosure({
  testId,
  summary,
  className = "onboarding-advanced",
  icon,
  children,
}: {
  testId: string;
  summary: string;
  className?: string;
  /** Among a list of rows: a phone draws it as one of them, with this icon. */
  icon?: VectorName;
  /** The options; a function gets the sheet's close, for a choice that leaves the step. */
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const compact = useCompact();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const body = typeof children === "function" ? children(close) : children;
  if (!compact)
    return (
      <details className={className} data-testid={testId}>
        <summary>{summary}</summary>
        {body}
      </details>
    );
  return (
    <>
      {icon ? (
        <ActionOnPhone icon={icon} tone="gray" variant="tintedGray" data-testid={testId} onClick={() => setOpen(true)}>
          {summary}
        </ActionOnPhone>
      ) : (
        <button type="button" className="advanced-link" data-testid={testId} onClick={() => setOpen(true)}>
          {summary}
          <VectorIcon name="chevronRight" size={16} />
        </button>
      )}
      {open && (
        <Sheet title={summary} width="small" testId={`${testId}-sheet`} onClose={close}>
          <div className="advanced-sheet">{body}</div>
        </Sheet>
      )}
    </>
  );
}
