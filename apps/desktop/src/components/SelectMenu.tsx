// A select drawn with Dropdown: the chosen value on a field-like trigger, its list over the content
// under it, so nothing moves. Name it with a visible label's id; the trigger is a button, so it is
// not wrapped in a <label> (a click on the list would reach the trigger again).

import { useId, useState } from "react";
import { Dropdown, DropdownChevron } from "./Dropdown";

export interface SelectOption<T> {
  value: T;
  label: string;
  testId?: string;
}

export function SelectMenu<T extends string | number>({
  value,
  options,
  onChange,
  testId,
  id,
  label,
  labelledBy,
  disabled = false,
  invalid = false,
  describedBy,
  className,
  align,
}: {
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  /** On the trigger; each value is `${testId}-${value}` unless it names its own. */
  testId: string;
  /** The trigger's id, for a `<label htmlFor>` beside it. */
  id?: string;
  /** The list's accessible name. */
  label: string;
  /** The visible label's id: the trigger is named by it and the chosen value. */
  labelledBy?: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  className?: string;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const valueId = useId();
  const chosen = options.find((o) => Object.is(o.value, value));
  return (
    <Dropdown
      open={open}
      onOpenChange={setOpen}
      value={value}
      options={options.map((o) => ({ value: o.value, text: o.label, content: o.label, testId: o.testId ?? `${testId}-${o.value}` }))}
      onPick={(v) => !Object.is(v, value) && onChange(v)}
      label={label}
      testId={`${testId}-menu`}
      className={className ? `select-menu ${className}` : "select-menu"}
      align={align}
      triggerProps={{
        className: "select-trigger",
        id,
        "data-testid": testId,
        "data-value": String(value),
        disabled,
        "aria-labelledby": labelledBy ? `${labelledBy} ${valueId}` : undefined,
        "aria-label": labelledBy ? undefined : label,
        "aria-invalid": invalid || undefined,
        "aria-describedby": describedBy,
      }}
      trigger={
        <>
          <span className="select-trigger-value" id={valueId}>{chosen?.label ?? ""}</span>
          <DropdownChevron />
        </>
      }
    />
  );
}
