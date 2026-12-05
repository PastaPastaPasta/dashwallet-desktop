// Multi-chain external cryptocurrency address and payment URI detector.
// Used on the Pay screen to recognize non-Dash addresses/URIs and hand them off
// to Dash DEX with destination asset, address, and amount pre-filled, as well as
// on the DEX screen for client-side destination/refund address validation.

import { t } from "../i18n";

export interface ExternalCryptoOption {
  assetId: string;
  symbol: string;
  chain: string;
  chainName: string;
  label: string;
}

export interface ExternalCryptoMatch {
  /** Canonical DEX chain code, e.g. "BTC", "ETH", "ARB", "SOL", "LTC". */
  chain: string;
  /** Human-readable network name, e.g. "Bitcoin", "Ethereum". */
  chainName: string;
  /** Primary ticker symbol, e.g. "BTC", "ETH", "SOL". */
  symbol: string;
  /** Default DEX catalog assetId, e.g. "BTC.BTC", "ETH.ETH", "SOL.SOL". */
  assetId: string;
  /** Cleaned destination address without URI scheme or query parameters. */
  address: string;
  /** Optional external-asset amount extracted from a payment URI (e.g. `?amount=0.01`). */
  externalAmount: string | null;
  /** True for 0x EVM addresses where the user may pick Ethereum / Arbitrum / Base / USDC / etc. */
  isEvm: boolean;
  /** Quick network/token choices when `isEvm` is true (bare 0x address). */
  evmChoices: ExternalCryptoOption[];
}

export const EVM_CHOICES: ExternalCryptoOption[] = [
  { assetId: "ETH.ETH", symbol: "ETH", chain: "ETH", chainName: "Ethereum", label: "ETH (Ethereum)" },
  { assetId: "ETH.USDC-0XA0B86991C6218B36C1D19D4A2E9EB0CE3606EB48", symbol: "USDC", chain: "ETH", chainName: "Ethereum", label: "USDC (Ethereum)" },
  { assetId: "ETH.USDT-0XDAC17F958D2EE523A2206206994597C13D831EC7", symbol: "USDT", chain: "ETH", chainName: "Ethereum", label: "USDT (Ethereum)" },
  { assetId: "ARB.ETH", symbol: "ETH", chain: "ARB", chainName: "Arbitrum", label: "ETH (Arbitrum)" },
  { assetId: "ARB.USDC-0XAF88D065E77C8CC2239327C5EDB3A432268E5831", symbol: "USDC", chain: "ARB", chainName: "Arbitrum", label: "USDC (Arbitrum)" },
  { assetId: "BASE.ETH", symbol: "ETH", chain: "BASE", chainName: "Base", label: "ETH (Base)" },
  { assetId: "BASE.USDC-0X833589FCD6EDB6E08F4C7C32D4F71B54BDA02913", symbol: "USDC", chain: "BASE", chainName: "Base", label: "USDC (Base)" },
  { assetId: "OP.ETH", symbol: "ETH", chain: "OP", chainName: "Optimism", label: "ETH (Optimism)" },
  { assetId: "POL.POL", symbol: "POL", chain: "POL", chainName: "Polygon", label: "POL (Polygon)" },
  { assetId: "BSC.BNB", symbol: "BNB", chain: "BSC", chainName: "BNB Chain", label: "BNB (BNB Chain)" },
  { assetId: "AVAX.AVAX", symbol: "AVAX", chain: "AVAX", chainName: "Avalanche", label: "AVAX (Avalanche)" },
];

const EVM_CHAIN_BY_ID: Record<string, { chain: string; chainName: string; symbol: string; assetId: string }> = {
  "1": { chain: "ETH", chainName: "Ethereum", symbol: "ETH", assetId: "ETH.ETH" },
  "10": { chain: "OP", chainName: "Optimism", symbol: "ETH", assetId: "OP.ETH" },
  "56": { chain: "BSC", chainName: "BNB Chain", symbol: "BNB", assetId: "BSC.BNB" },
  "100": { chain: "GNO", chainName: "Gnosis", symbol: "xDAI", assetId: "GNO.XDAI" },
  "137": { chain: "POL", chainName: "Polygon", symbol: "POL", assetId: "POL.POL" },
  "8453": { chain: "BASE", chainName: "Base", symbol: "ETH", assetId: "BASE.ETH" },
  "42161": { chain: "ARB", chainName: "Arbitrum", symbol: "ETH", assetId: "ARB.ETH" },
  "43114": { chain: "AVAX", chainName: "Avalanche", symbol: "AVAX", assetId: "AVAX.AVAX" },
};

export const SPL_TOKENS: Record<string, { symbol: string; assetId: string }> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", assetId: "SOL.USDC-EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", assetId: "SOL.USDT-Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
};

/** USDC and USDT on these chains use 6 decimals. */
function evmToken(chain: string, contract: string): ExternalCryptoOption | null {
  const suffix = `-${contract.toUpperCase()}`;
  return EVM_CHOICES.find((c) => c.chain === chain && c.assetId.toUpperCase().endsWith(suffix)) ?? null;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32_GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32_CONST = 1;
const BECH32M_CONST = 0x2bc830a3;

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= BECH32_GENERATOR[i];
  }
  return chk >>> 0;
}

function bech32Decode(raw: string): { hrp: string; data: number[]; constant: number } | null {
  const s = raw.toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 1 || sep + 7 > s.length) return null;
  const hrp = s.slice(0, sep);
  const data: number[] = [];
  for (const ch of s.slice(sep + 1)) {
    const v = BECH32_CHARSET.indexOf(ch);
    if (v < 0) return null;
    data.push(v);
  }
  const expanded = [...hrp].map((c) => c.charCodeAt(0) >> 5);
  expanded.push(0);
  for (const c of hrp) expanded.push(c.charCodeAt(0) & 31);
  return { hrp, data: data.slice(0, -6), constant: bech32Polymod([...expanded, ...data]) };
}

function segwitChecksumOk(s: string, hrp: string): boolean {
  const d = bech32Decode(s);
  if (!d || d.hrp !== hrp || d.data.length === 0) return false;
  return d.constant === (d.data[0] === 0 ? BECH32_CONST : BECH32M_CONST);
}

function bech32ChecksumOk(s: string, hrp: string): boolean {
  const d = bech32Decode(s);
  return d !== null && d.hrp === hrp && d.constant === BECH32_CONST;
}

const BECH32_CHECKS: Record<string, { name: string; prefix: string; ok: (s: string) => boolean }> = {
  BTC: { name: "Bitcoin", prefix: "bc1", ok: (s) => segwitChecksumOk(s, "bc") },
  LTC: { name: "Litecoin", prefix: "ltc1", ok: (s) => segwitChecksumOk(s, "ltc") },
  THOR: { name: "THORChain", prefix: "thor1", ok: (s) => bech32ChecksumOk(s, "thor") },
  MAYA: { name: "Maya", prefix: "maya1", ok: (s) => bech32ChecksumOk(s, "maya") },
};
const DASH_LIKE_BASE58 = /^[X7y8][1-9A-HJ-NP-Za-km-z]{33}$/;
const DASH_LIKE_BECH32 = /^(?:t?dash1|pts1|ps1)[a-z0-9]+$/i;
const DASH_URI = /^(?:dash:|pay:|dashpay:|dashwallet:)/i;

function isDashLike(text: string): boolean {
  return DASH_URI.test(text) || DASH_LIKE_BASE58.test(text) || DASH_LIKE_BECH32.test(text);
}

function parseQuery(raw: string): URLSearchParams {
  const q = raw.indexOf("?");
  return new URLSearchParams(q >= 0 ? raw.slice(q + 1) : "");
}

function stripQuery(raw: string): string {
  const q = raw.indexOf("?");
  return (q >= 0 ? raw.slice(0, q) : raw).trim();
}

function parsePositiveAmount(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
  if (!(Number(trimmed) > 0)) return null;
  return trimmed.startsWith(".") ? `0${trimmed}` : trimmed;
}

function weiToDecimal(raw: string | null, decimals = 18): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  // EIP-681 `value` may be in scientific notation like `1e18` or plain integer wei.
  if (/^\d+(?:\.\d+)?[eE]\+?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    const eth = n / 10 ** decimals;
    return eth > 0 ? String(Number(eth.toPrecision(8))) : null;
  }
  if (!/^\d+$/.test(trimmed)) return null;
  const padded = trimmed.padStart(decimals + 1, "0");
  const split = padded.length - decimals;
  const whole = padded.slice(0, split).replace(/^0+/, "") || "0";
  const frac = padded.slice(split).replace(/0+$/, "");
  const out = frac ? `${whole}.${frac}` : whole;
  return out === "0" ? null : out;
}

function makeMatch(
  chain: string,
  chainName: string,
  symbol: string,
  assetId: string,
  address: string,
  externalAmount: string | null = null,
  isEvm = false,
): ExternalCryptoMatch {
  return {
    chain,
    chainName,
    symbol,
    assetId,
    address,
    externalAmount,
    isEvm,
    evmChoices: isEvm ? EVM_CHOICES : [],
  };
}

function matchBareAddress(raw: string, amount: string | null = null): ExternalCryptoMatch | null {
  const s = raw.trim();
  if (!s || isDashLike(s)) return null;

  // Bitcoin Bech32 / Taproot (bc1q / bc1p)
  if (/^bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38,87}$/i.test(s)) {
    return makeMatch("BTC", "Bitcoin", "BTC", "BTC.BTC", s, amount);
  }
  // Bitcoin Legacy / P2SH (1... or 3..., 26-35 chars)
  if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)) {
    return makeMatch("BTC", "Bitcoin", "BTC", "BTC.BTC", s, amount);
  }
  // Sui 32-byte hex (must be checked before 20-byte EVM)
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) {
    return makeMatch("SUI", "Sui", "SUI", "SUI.SUI", s, amount);
  }
  // EVM 20-byte hex (Ethereum, Arbitrum, Base, Optimism, Polygon, BNB, Avalanche, Gnosis)
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) {
    return makeMatch("ETH", "Ethereum / EVM", "ETH", "ETH.ETH", s, amount, true);
  }
  // Litecoin Bech32 / Legacy / P2SH
  if (/^ltc1[a-z0-9]{38,59}$/i.test(s) || /^[LM][1-9A-HJ-NP-Za-km-z]{26,33}$/.test(s)) {
    return makeMatch("LTC", "Litecoin", "LTC", "LTC.LTC", s, amount);
  }
  // Dogecoin P2PKH (D..., 34 chars)
  if (/^D[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) {
    return makeMatch("DOGE", "Dogecoin", "DOGE", "DOGE.DOGE", s, amount);
  }
  // Bitcoin Cash CashAddr (q... or p..., 42 chars)
  if (/^[qp][a-z0-9]{41}$/i.test(s)) {
    return makeMatch("BCH", "Bitcoin Cash", "BCH", "BCH.BCH", s, amount);
  }
  // Zcash transparent (t1/t3) or unified (u1)
  if (/^t[13][1-9A-HJ-NP-Za-km-z]{33}$/.test(s) || /^u1[a-z0-9]{100,}$/i.test(s)) {
    return makeMatch("ZEC", "Zcash", "ZEC", "ZEC.ZEC", s, amount);
  }
  // XRP Ledger classic address (r..., 25-35 chars)
  if (/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(s)) {
    return makeMatch("XRP", "XRP Ledger", "XRP", "XRP.XRP", s, amount);
  }
  // Cardano Shelley (addr1...)
  if (/^addr1[a-z0-9]{50,}$/i.test(s)) {
    return makeMatch("ADA", "Cardano", "ADA", "ADA.ADA", s, amount);
  }
  // TRON (T..., 34 chars)
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s)) {
    return makeMatch("TRON", "TRON", "TRX", "TRON.TRX", s, amount);
  }
  // TON user-friendly (EQ... / UQ..., 48 chars base64url)
  if (/^(?:EQ|UQ)[A-Za-z0-9_-]{46}$/.test(s)) {
    return makeMatch("TON", "TON", "TON", "TON.TON", s, amount);
  }
  // THORChain (thor1...)
  if (/^thor1[a-z0-9]{38}$/i.test(s)) {
    return makeMatch("THOR", "THORChain", "RUNE", "THOR.RUNE", s, amount);
  }
  // Maya Protocol (maya1...)
  if (/^maya1[a-z0-9]{38}$/i.test(s)) {
    return makeMatch("MAYA", "Maya Protocol", "CACAO", "MAYA.CACAO", s, amount);
  }
  // NEAR named account (*.near)
  if (/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\.near$/.test(s)) {
    return makeMatch("NEAR", "NEAR", "NEAR", "NEAR.NEAR", s, amount);
  }
  // Solana Ed25519 Base58 public key (43-44 chars, never Dash prefix)
  if (s.length >= 43 && s.length <= 44 && BASE58.test(s)) {
    return makeMatch("SOL", "Solana", "SOL", "SOL.SOL", s, amount);
  }
  return null;
}

/**
 * Recognizes an external (non-Dash) cryptocurrency address or payment URI.
 * Returns `null` for Dash addresses, Dash URIs, plain usernames, or unrecognized text.
 */
export function detectExternalCrypto(raw: string): ExternalCryptoMatch | null {
  const input = raw.trim();
  if (!input || isDashLike(input)) return null;

  const schemeMatch = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(input);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    const rest = schemeMatch[2];
    const params = parseQuery(rest);
    const body = stripQuery(rest).replace(/^\/\//, "");
    const amount = parsePositiveAmount(params.get("amount"));

    switch (scheme) {
      case "bitcoin": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "BTC" ? m : null;
      }
      case "ethereum": {
        // EIP-681: ethereum:[pay-]<addr>[@<chainId>][/transfer?address=...&uint256=...]
        const cleanBody = body.replace(/^pay-/i, "");
        const [addrWithChain, fn] = cleanBody.split("/");
        const [addr, chainId] = addrWithChain.split("@");
        if (fn !== undefined) {
          const evm = EVM_CHAIN_BY_ID[chainId || "1"];
          const token = fn === "transfer" && evm && /^0x[0-9a-fA-F]{40}$/.test(addr) ? evmToken(evm.chain, addr) : null;
          const to = params.get("address")?.trim() ?? "";
          if (!token || !/^0x[0-9a-fA-F]{40}$/.test(to)) return null;
          return makeMatch(token.chain, evm.chainName, token.symbol, token.assetId, to, amount ?? weiToDecimal(params.get("uint256"), 6));
        }
        const recipient = addr;
        if (!/^0x[0-9a-fA-F]{40}$/.test(recipient)) return null;
        const val = amount ?? weiToDecimal(params.get("value"));
        if (chainId !== undefined) {
          const evm = EVM_CHAIN_BY_ID[chainId];
          if (!evm) return null;
          return makeMatch(evm.chain, evm.chainName, evm.symbol, evm.assetId, recipient, val, true);
        }
        return makeMatch("ETH", "Ethereum / EVM", "ETH", "ETH.ETH", recipient, val, true);
      }
      case "solana": {
        if (!(body.length >= 32 && body.length <= 44 && BASE58.test(body))) return null;
        const mint = params.get("spl-token");
        if (mint === null) return makeMatch("SOL", "Solana", "SOL", "SOL.SOL", body, amount);
        const token = Object.hasOwn(SPL_TOKENS, mint.trim()) ? SPL_TOKENS[mint.trim()] : null;
        return token ? makeMatch("SOL", "Solana", token.symbol, token.assetId, body, amount) : null;
      }
      case "litecoin": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "LTC" ? m : null;
      }
      case "dogecoin": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "DOGE" ? m : null;
      }
      case "bitcoincash": {
        const m = matchBareAddress(body, amount);
        if (m && m.chain === "BCH") return { ...m, address: `bitcoincash:${m.address}` };
        if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(body)) {
          return makeMatch("BCH", "Bitcoin Cash", "BCH", "BCH.BCH", body, amount);
        }
        return null;
      }
      case "zcash": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "ZEC" ? m : null;
      }
      case "ripple":
      case "xrpl": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "XRP" ? m : null;
      }
      case "web+cardano":
      case "cardano": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "ADA" ? m : null;
      }
      case "tron": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "TRON" ? m : null;
      }
      case "ton": {
        // Reject comment/payload-bearing TON links: Sell swaps cannot forward destination memos.
        if (params.get("text") || params.get("bin") || params.get("comment")) return null;
        const addr = body.replace(/^transfer\//i, "");
        const rawAmt = params.get("amount")?.trim() ?? null;
        const tonAmount = rawAmt && /^\d+$/.test(rawAmt) ? weiToDecimal(rawAmt, 9) : amount;
        const m = matchBareAddress(addr, tonAmount);
        return m && m.chain === "TON" ? m : null;
      }
      case "sui": {
        const receiver = params.get("receiver")?.trim() || body;
        const rawAmt = params.get("amount")?.trim() ?? null;
        const suiAmount = rawAmt && /^\d+$/.test(rawAmt) ? weiToDecimal(rawAmt, 9) : amount;
        const m = matchBareAddress(receiver, suiAmount);
        return m && m.chain === "SUI" ? m : null;
      }
      case "near": {
        const m = matchBareAddress(body, amount);
        return m && m.chain === "NEAR" ? m : null;
      }
      default:
        return null;
    }
  }

  return matchBareAddress(input);
}

/** Validates an address for a specific DEX chain (client-side helper mirroring dw-app). */
export function validateDexAddress(chain: string, raw: string): string | null {
  const shapeError = validateDexAddressShape(chain, raw);
  if (shapeError) return shapeError;
  const s = raw.trim();
  const check = BECH32_CHECKS[chain.toUpperCase()];
  if (check && s.toLowerCase().startsWith(check.prefix) && !check.ok(s)) {
    return t("dex.address.typo", { chain: check.name });
  }
  return null;
}

function validateDexAddressShape(chain: string, raw: string): string | null {
  const s = raw.trim();
  if (!s) return "Enter an address.";
  if (isDashLike(s)) return "This looks like a Dash address. Enter an address for the selected external asset.";
  const c = chain.toUpperCase();
  const evm = new Set(["ETH", "ARB", "BASE", "OP", "POL", "BSC", "AVAX", "GNO"]);
  if (evm.has(c)) {
    return /^0x[0-9a-fA-F]{40}$/.test(s) ? null : "Enter a valid 0x EVM address (42 characters).";
  }
  switch (c) {
    case "BTC":
      return /^bc1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38,87}$/i.test(s) || /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)
        ? null
        : "Enter a valid Bitcoin address (bc1…, 1…, or 3…).";
    case "SOL":
      return s.length >= 32 && s.length <= 44 && BASE58.test(s) ? null : "Enter a valid Solana address.";
    case "LTC":
      return /^ltc1[a-z0-9]{38,59}$/i.test(s) || /^[LM][1-9A-HJ-NP-Za-km-z]{26,33}$/.test(s)
        ? null
        : "Enter a valid Litecoin address (ltc1…, L…, or M…).";
    case "DOGE":
      return /^D[1-9A-HJ-NP-Za-km-z]{33}$/.test(s) ? null : "Enter a valid Dogecoin address (D…).";
    case "BCH":
      return /^(?:bitcoincash:)?[qp][a-z0-9]{41}$/i.test(s) || /^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(s)
        ? null
        : "Enter a valid Bitcoin Cash address.";
    case "ZEC":
      return /^t[13][1-9A-HJ-NP-Za-km-z]{33}$/.test(s) || /^u1[a-z0-9]{100,}$/i.test(s)
        ? null
        : "Enter a valid Zcash address.";
    case "XRP":
      return /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(s) ? null : "Enter a valid XRP address (r…).";
    case "ADA":
      return /^addr1[a-z0-9]{50,}$/i.test(s) ? null : "Enter a valid Cardano address (addr1…).";
    case "TRON":
      return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(s) ? null : "Enter a valid TRON address (T…).";
    case "TON":
      return /^(?:EQ|UQ)[A-Za-z0-9_-]{46}$/.test(s) ? null : "Enter a valid TON address (EQ… or UQ…).";
    case "SUI":
      return /^0x[0-9a-fA-F]{64}$/.test(s) ? null : "Enter a valid Sui address (0x + 64 hex chars).";
    case "THOR":
      return /^thor1[a-z0-9]{38}$/i.test(s) ? null : "Enter a valid THORChain address (thor1…).";
    case "MAYA":
      return /^maya1[a-z0-9]{38}$/i.test(s) ? null : "Enter a valid Maya address (maya1…).";
    case "NEAR":
      return /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?\.near$/.test(s) || /^[0-9a-f]{64}$/i.test(s)
        ? null
        : "Enter a valid NEAR account (e.g. alice.near).";
    default:
      return s.length >= 16 && !/\s/.test(s) ? null : "Enter a valid destination address.";
  }
}
