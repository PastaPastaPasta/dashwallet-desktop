// The fixture's Platform tokens (tokens.ts) through the generated commands: the list's order and
// sources, proved and unproved balances, a token's transfers, and add and remove with the
// engine's refusals.

import { clearMocks } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as cmd from "../api/generated/commands";
import { IDENTITY } from "./dashpay";
import { installFixture } from "./index";
import { FIXTURE_WALLET_ID as W, type ScenarioName } from "./scenarios";
import { TOKEN } from "./tokens";

const ME = IDENTITY.alice;
const codeOf = (p: Promise<unknown>) => p.then(() => "ok", (e: { code: string }) => e.code);
const install = (scenario: ScenarioName) => {
  vi.stubGlobal("window", globalThis);
  installFixture({ scenario });
};

afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
});

describe("fixture tokens", () => {
  it("lists nothing in a registered wallet without a shortlist", async () => {
    install("dashpay-registered");
    expect(await cmd.tokenBalances(W, ME)).toEqual([]);
  });

  it("lists the shortlist then the user's tokens, with absent balances as 0", async () => {
    install("dashpay-tokens");
    const rows = await cmd.tokenBalances(W, ME);
    expect(rows.map((r) => [r.token?.name, r.source, r.balance])).toEqual([
      ["Gem", "default", "1250000000000"],
      ["Ticket", "default", "0"],
      ["Loyalty point", "added", "4250"],
    ]);
    expect(await codeOf(cmd.tokenBalances(W, IDENTITY.bob))).toBe("identity.not_found");
  });

  it("keeps a token Platform has no record of as an unreadable row, and fails a read Platform does not answer", async () => {
    install("dashpay-tokens-unreadable");
    expect((await cmd.tokenBalances(W, ME)).find((r) => r.tokenId === TOKEN.gone)).toEqual({ tokenId: TOKEN.gone, source: "added", token: null, unreadable: "notFound", balance: null });
    expect(await codeOf(cmd.tokenHistory(W, ME, TOKEN.gone))).toBe("invalid_argument");
    await cmd.tokenRemove(W, TOKEN.gone);
    expect((await cmd.tokenBalances(W, ME)).map((r) => r.tokenId)).not.toContain(TOKEN.gone);
    install("dashpay-tokens-error");
    expect(await codeOf(cmd.tokenBalances(W, ME))).toBe("platform.unavailable");
  });

  it("keeps a token whose proof does not verify as an unverified row, and refuses to add it", async () => {
    install("dashpay-tokens-unverified");
    expect((await cmd.tokenBalances(W, ME)).find((r) => r.tokenId === TOKEN.forged)).toEqual({ tokenId: TOKEN.forged, source: "added", token: null, unreadable: "unverified", balance: null });
    await cmd.tokenRemove(W, TOKEN.forged);
    expect(await codeOf(cmd.tokenAdd(W, TOKEN.forged))).toBe("platform.proof_invalid");
  });

  it("returns a token's transfers newest first, or kept: false without a history", async () => {
    install("dashpay-tokens");
    const gem = await cmd.tokenHistory(W, ME, TOKEN.gem);
    expect(gem.kept).toBe(true);
    expect(gem.transfers.map((t) => t.direction)).toEqual(["sent", "received", "received"]);
    const ticket = await cmd.tokenHistory(W, ME, TOKEN.ticket);
    expect(ticket).toMatchObject({ kept: false, transfers: [] });
    expect(await codeOf(cmd.tokenHistory(W, ME, TOKEN.unnamed))).toBe("invalid_argument");
  });

  it("adds a token Platform knows, refuses one it does not, and removes only the user's", async () => {
    install("dashpay-tokens");
    expect(await codeOf(cmd.tokenAdd(W, "Unknown1111111111111111111111111111111111111"))).toBe("invalid_argument");
    expect((await cmd.tokenAdd(W, TOKEN.unnamed)).source).toBe("added");
    expect((await cmd.tokenBalances(W, ME)).map((r) => r.tokenId)).toContain(TOKEN.unnamed);
    expect(await codeOf(cmd.tokenRemove(W, TOKEN.gem))).toBe("invalid_argument");
    await cmd.tokenRemove(W, TOKEN.unnamed);
    expect((await cmd.tokenBalances(W, ME)).map((r) => r.tokenId)).not.toContain(TOKEN.unnamed);
  });
});
