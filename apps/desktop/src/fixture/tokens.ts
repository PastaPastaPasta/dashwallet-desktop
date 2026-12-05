// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
// The fixture's Platform tokens (tokens.rs): the wallet's token list (this build's shortlist, then
// the user's), each token as its contract configures it, the identity's balances and the token's
// transfers. Platform here knows the tokens in `known`; adding another is the engine's
// `invalid_argument`, and a listed token it does not know is an unreadable row (`token: null`,
// `unreadable: "notFound"`); one in `unverified` is a row whose answer did not verify.
// Balances are per identity; a missing one is a proved absence (0), and a token in `unproved` is
// one Platform gave no proved answer for.

import type { AppError } from "../api/generated/commands";
import type { TokenBalance } from "../api/generated/TokenBalance";
import type { TokenInfo } from "../api/generated/TokenInfo";
import type { TokenTransfer } from "../api/generated/TokenTransfer";
import type { TokenUnreadableName } from "../api/generated/TokenUnreadableName";
import { IDENTITY } from "./dashpay";
import type { Handlers } from "./handlers";
import type { World } from "./scenarios";
import { FIXTURE_NOW } from "./wallet";

const DAY_MS = 86_400_000;
const NOW_MS = FIXTURE_NOW.getTime();

/** Fixture token ids: base58, the length of a 32-byte identifier. */
export const TOKEN = {
  gem: "GEMtokenFixture1111111111111111111111111111",
  ticket: "TiCKETtokenFixture11111111111111111111111111",
  loyalty: "LoYALtyTokenFixture1111111111111111111111111",
  unnamed: "UNNaMEDtokenFixture111111111111111111111111",
  /** On no network: an added token Platform has no record of. */
  gone: "GoNEtokenFixture111111111111111111111111111",
  /** An added token whose proof does not verify. */
  forged: "FoRGEDtokenFixture11111111111111111111111111",
} as const;

type Known = Omit<TokenInfo, "source">;

export interface TokenWorld {
  known: Record<string, Known>;
  /** This build's shortlist, in order. */
  defaults: string[];
  /** The user's tokens per wallet, oldest first. */
  added: Record<string, string[]>;
  /** identity → token → balance in the smallest unit. */
  balances: Record<string, Record<string, string>>;
  /** Tokens Platform gives no proved balance for. */
  unproved: string[];
  /** Tokens whose answer does not verify (`proof_invalid`): unreadable rows. */
  unverified: string[];
  /** `${identity} ${token}` → transfers, newest first. */
  history: Record<string, TokenTransfer[]>;
  /** The next balance or history read fails as Platform being unavailable. */
  failBalances?: boolean;
  failHistory?: boolean;
}

interface Deps {
  fail: (code: AppError["code"], message: string, data?: AppError["data"]) => AppError;
  wallet: (w: World, walletId: string) => unknown;
  /** Throws `identity.not_found` unless `identity` is one of the wallet's. */
  identityOf: (w: World, walletId: string, identity: string) => unknown;
}

const known = (tokenId: string, name: string, plural: string, decimals: number, kept: boolean, position = 0): Known => ({
  tokenId,
  contractId: `C${tokenId.slice(1)}`,
  position,
  name,
  pluralName: plural,
  decimals,
  keepsTransferHistory: kept,
});

const transfer = (n: number, direction: TokenTransfer["direction"], counterparty: string, amount: string, daysAgo: number, publicNote: string | null = null): TokenTransfer => ({
  id: `TR${String(n).padStart(3, "0")}`.padEnd(43, "1"),
  direction,
  counterparty,
  amount,
  createdAtMs: NOW_MS - daysAgo * DAY_MS,
  publicNote,
});

/** Platform's tokens with an empty list: what this build ships, no shortlist yet. */
export function tokenWorld(): TokenWorld {
  return {
    known: {
      [TOKEN.gem]: known(TOKEN.gem, "Gem", "Gems", 8, true),
      [TOKEN.ticket]: known(TOKEN.ticket, "Ticket", "Tickets", 0, false, 1),
      [TOKEN.loyalty]: known(TOKEN.loyalty, "Loyalty point", "Loyalty points", 2, true),
      [TOKEN.unnamed]: known(TOKEN.unnamed, "", "", 4, true),
    },
    defaults: [],
    added: {},
    balances: {},
    unproved: [],
    unverified: [],
    history: {},
  };
}

/** A shortlist of two, a token the user added, balances for `identity` and Gem's transfers. */
export function heldTokens(identity: string, walletId: string): TokenWorld {
  const w = tokenWorld();
  w.defaults = [TOKEN.gem, TOKEN.ticket];
  w.added = { [walletId]: [TOKEN.loyalty] };
  w.balances = { [identity]: { [TOKEN.gem]: "1250000000000", [TOKEN.loyalty]: "4250" } };
  w.history = {
    [`${identity} ${TOKEN.gem}`]: [
      transfer(1, "sent", IDENTITY.bob, "25000000000", 1, "Lunch"),
      transfer(2, "received", IDENTITY.alice === identity ? IDENTITY.carol : IDENTITY.alice, "1000000000000", 6),
      transfer(3, "received", IDENTITY.dave, "275000000000", 21),
    ],
  };
  return w;
}

function tokens(w: World): TokenWorld {
  return (w.tokens ??= tokenWorld());
}

interface Listed {
  tokenId: string;
  source: TokenInfo["source"];
  /** `null` when the token is unreadable. */
  info: TokenInfo | null;
  unreadable: TokenUnreadableName | null;
}

function list(w: World, walletId: string): Listed[] {
  const t = tokens(w);
  const out: Listed[] = [];
  const push = (tokenId: string, source: TokenInfo["source"]) => {
    if (out.some((x) => x.tokenId === tokenId)) return;
    const known = t.unverified.includes(tokenId) ? undefined : t.known[tokenId];
    const unreadable = known ? null : t.unverified.includes(tokenId) ? "unverified" : "notFound";
    out.push({ tokenId, source, info: known ? { ...known, source } : null, unreadable });
  };
  for (const id of t.defaults) push(id, "default");
  for (const id of t.added[walletId] ?? []) push(id, "added");
  return out;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export function tokenHandlers(d: Deps): Handlers {
  const tokenArg = (token: string) => {
    if (!BASE58.test(token.trim())) throw d.fail("invalid_argument", "token is not a base58 identifier");
    return token.trim();
  };
  const unavailable = () => d.fail("platform.unavailable", "fixture: Platform can't read the tokens");
  return {
    token_balances: ({ walletId, identity }, { world }) => {
      d.wallet(world, walletId);
      d.identityOf(world, walletId, identity);
      const t = tokens(world);
      if (t.failBalances) throw unavailable();
      return list(world, walletId).map(
        ({ tokenId, source, info, unreadable }): TokenBalance => ({
          tokenId,
          source,
          token: info,
          unreadable,
          balance: info === null || t.unproved.includes(tokenId) ? null : (t.balances[identity]?.[tokenId] ?? "0"),
        }),
      );
    },
    token_history: ({ walletId, identity, token }, { world }) => {
      d.wallet(world, walletId);
      d.identityOf(world, walletId, identity);
      const id = tokenArg(token);
      const listed = list(world, walletId).find((x) => x.tokenId === id);
      if (!listed) throw d.fail("invalid_argument", "the token is not on this wallet's list");
      const info = listed.info;
      if (!info) throw d.fail("invalid_argument", "Platform has no token with this id");
      const t = tokens(world);
      if (t.failHistory) throw unavailable();
      if (!info.keepsTransferHistory) return { token: info, kept: false, transfers: [] };
      return { token: info, kept: true, transfers: t.history[`${identity} ${id}`] ?? [] };
    },
    token_add: ({ walletId, token }, { world }) => {
      d.wallet(world, walletId);
      const id = tokenArg(token);
      const listed = list(world, walletId).find((x) => x.tokenId === id);
      if (listed?.info) return listed.info;
      if (listed) throw d.fail("invalid_argument", "Platform has no token with this id");
      const t = tokens(world);
      if (t.unverified.includes(id)) throw d.fail("platform.proof_invalid", "fixture: the token's proof does not verify");
      const found = t.known[id];
      if (!found) throw d.fail("invalid_argument", "Platform has no token with this id");
      t.added[walletId] = [...(t.added[walletId] ?? []), id];
      return { ...found, source: "added" };
    },
    token_remove: ({ walletId, token }, { world }) => {
      d.wallet(world, walletId);
      const id = tokenArg(token);
      const t = tokens(world);
      if (t.defaults.includes(id)) throw d.fail("invalid_argument", "a default token cannot be removed");
      t.added[walletId] = (t.added[walletId] ?? []).filter((x) => x !== id);
      return null;
    },
  };
}
