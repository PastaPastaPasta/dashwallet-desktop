import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BackendContext } from "../api/queries";
import type { Backend } from "../api/backend";
import { TransferOutcome } from "./TransferOutcome";

const stubBackend = { openTxInExplorer: async () => undefined } as unknown as Backend;

const render = (identifiers: readonly { value: string; transaction?: boolean }[]) =>
  renderToStaticMarkup(
    createElement(
      BackendContext.Provider,
      { value: stubBackend },
      createElement(TransferOutcome, {
        title: "Done",
        success: true,
        kind: "testnet",
        prefix: "transfer",
        detailsOpen: false,
        identifiers,
      }),
    ),
  );

describe("TransferOutcome explorer test ids", () => {
  it("keeps transfer-outcome-explorer for a single transaction identifier", () => {
    const html = render([{ value: "a".repeat(64), transaction: true }]);
    const ids = [...html.matchAll(/data-testid="(transfer-outcome-explorer[^"]*)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["transfer-outcome-explorer"]);
  });

  it("gives each explorer link a unique data-testid when several transaction identifiers are shown", () => {
    const html = render([
      { value: "a".repeat(64), transaction: true },
      { value: "b".repeat(64), transaction: true },
    ]);
    const ids = [...html.matchAll(/data-testid="(transfer-outcome-explorer[^"]*)"/g)].map((m) => m[1]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});
