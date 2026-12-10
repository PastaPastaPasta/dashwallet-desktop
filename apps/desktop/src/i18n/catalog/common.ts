import type { Tree } from "../core";

export const common = {
  pendingAmount: "{amount} pending",
  fundsConfirming: "{amount} is still confirming. Try again in a few minutes.",
  noSpendable: "No spendable Dash is available.",
  cancel: "Cancel",
  save: "Save",
  /** "a, b and c": the last two items of a list. */
  listLast: "{rest} and {last}",
  listSeparator: ", ",
  /** An amount field holds text that is no amount; `example` is a number in the unit, as typed. */
  invalidAmount: "Enter an amount in {unit}, for example {example}.",
} as const satisfies Tree;
