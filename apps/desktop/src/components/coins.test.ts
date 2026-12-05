import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Utxo } from "../api/generated/types";
import { display } from "../format/display";
import { CoinTable } from "./coins";

const coin = (vout: number, coinjoinRounds: number | null): Utxo => ({
  outpoint: { txid: "ab".repeat(32), vout },
  address: "yXdjeVZqmWp4ZcVJ2Hh8hcFhUzFE8wD1Cd",
  amount: 10_000_100,
  confirmations: 1,
  blockHeight: 100,
  timestamp: null,
  instantLocked: false,
  chainLocked: false,
  userLocked: false,
  reserved: false,
  label: null,
  isChange: false,
  isCoinbase: false,
  coinjoinDenominated: coinjoinRounds !== null,
  coinjoinRounds,
  spendable: true,
  assetLockSpendable: true,
  excluded: null,
  pendingUnproven: false,
});

const statusCells = (coins: Utxo[]) => {
  const html = renderToStaticMarkup(
    createElement(CoinTable, {
      coins,
      shown: display({ unit: "dash", decimalDigits: 2 }, { kind: "testnet", dirName: "testnet", unitName: "tDASH" }),
      selected: new Set<string>(),
      onToggle: () => {},
    }),
  );
  return coins.map((_, vout) => html.split(`data-testid="coin-abababab-${vout}"`)[1]?.split("</tr>")[0] ?? "");
};

describe("coin status (#1684)", () => {
  it("names a CoinJoin coin's rounds without calling an unfinished coin mixed", () => {
    const [zero, one, two, plain] = statusCells([coin(0, 0), coin(1, 1), coin(2, 2), coin(3, null)]);
    expect(zero).toContain("0 mixing rounds");
    expect(one).toContain("1 mixing round<");
    expect(two).toContain("2 mixing rounds");
    for (const row of [zero, one, two, plain]) expect(row).not.toContain("Mixed");
  });
});
