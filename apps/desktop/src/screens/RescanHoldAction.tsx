import { openRescan, RESCAN_HOLD_TEXT } from "../app/rescanHold";
import { DashButton } from "../components/basics";
import { useT } from "../i18n";

/** Why the Dash wallet offers nothing while a rescan is owed, and the way to Rescan. `before` runs
 * first, to close the sheet it is shown in. */
export function RescanHoldAction({ before, text = false }: { before?: () => void; text?: boolean }) {
  useT();
  return (
    <>
      {text && (
        <p className="field-hint" role="status" data-testid="rescan-hold">
          {RESCAN_HOLD_TEXT.text}
        </p>
      )}
      <div className="card-actions">
        <DashButton
          variant="tintedBlue"
          size="small"
          type="button"
          data-testid="rescan-hold-action"
          onClick={() => {
            before?.();
            openRescan();
          }}
        >
          {RESCAN_HOLD_TEXT.action}
        </DashButton>
      </div>
    </>
  );
}
