// Builds a valid DashPay Connect v2 testnet request URI (`dashpay://connect?v=2&n=t&r=...`)
// matching the binary wire codec in `rust/crates/dw-uri/src/connect.rs` and
// `rust/crates/dw-uri/testdata/app_connect/app-connect-vectors.json`.

const TAG_AUTH_BINDING = 0x02;
const TAG_CREATED_AT = 0x06;
const BOUNDS_GROUP = 0x02;
const LEVEL_HIGH = 0x02;

function writeVarUint(out: number[], value: number): void {
  let n = value >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
}

function writeU64BE(out: number[], value: bigint): void {
  for (let shift = 56n; shift >= 0n; shift -= 8n) {
    out.push(Number((value >> shift) & 0xffn));
  }
}

function writeTlv(out: number[], tag: number, payload: number[]): void {
  out.push(tag);
  writeVarUint(out, payload.length);
  out.push(...payload);
}

function hexToBytes(hex: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < hex.length; i += 2) {
    bytes.push(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return bytes;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Valid compressed secp256k1 point from `rust/crates/dw-uri/testdata/app_connect/app-connect-vectors.json`.
const FIXTURE_APP_EPH_PUB_HEX =
  "03e83cb927e85f96ae50a95ca3be21cc7a3755139a941b15d99b01af4fecf0d270";
// Fixture appId & groupId from `app-connect-vectors.json`.
const FIXTURE_APP_ID_HEX =
  "f8833c7a2d58ab816c24ae915fe2aa94676588b467ba1e9f2b24c1a3df7fdb78";
const FIXTURE_GROUP_ID_HEX =
  "b0590e59269c6885acf71d27ddfce85187e2cc9736c42e958127cd35be6d38e8";

/**
 * Builds a syntactically valid DashPay Connect v2 testnet request URI using
 * the repo's App Connect v2 TLV codec and test-vector public key/ids, with a
 * fresh `createdAtMs` and 7-day `expiresAtMs`.
 *
 * When `callbackUrl` is provided, appends `&cb=...` so the wallet can verify
 * that the callback host matches the WalletConnect session's peer origin.
 */
export function buildTestnetAppConnectUri(
  label = "WC Test Dapp",
  callbackUrl?: string,
): string {
  const nowMs = BigInt(Date.now());
  const expiresMs = nowMs + 7n * 24n * 60n * 60n * 1000n;
  const labelBytes = Array.from(new TextEncoder().encode(label));

  const out: number[] = [];
  // Version byte = 2
  out.push(0x02);
  // 33-byte compressed app ephemeral public key
  out.push(...hexToBytes(FIXTURE_APP_EPH_PUB_HEX));
  // 32-byte app id
  out.push(...hexToBytes(FIXTURE_APP_ID_HEX));
  // Length-prefixed UTF-8 label
  writeVarUint(out, labelBytes.length);
  out.push(...labelBytes);

  // One HIGH group auth binding with 0.001 DASH (100_000_000 credits) budget.
  const binding: number[] = [];
  binding.push(BOUNDS_GROUP);
  binding.push(LEVEL_HIGH);
  binding.push(...hexToBytes(FIXTURE_GROUP_ID_HEX));
  writeU64BE(binding, 100_000_000n);
  writeU64BE(binding, expiresMs);
  writeTlv(out, TAG_AUTH_BINDING, binding);

  // Created-at timestamp TLV
  const createdPayload: number[] = [];
  writeU64BE(createdPayload, nowMs);
  writeTlv(out, TAG_CREATED_AT, createdPayload);

  const base = `dashpay://connect?v=2&n=t&r=${base64UrlEncode(new Uint8Array(out))}`;
  const trimmedCb = callbackUrl?.trim();
  if (!trimmedCb) return base;
  return `${base}&cb=${encodeURIComponent(trimmedCb)}`;
}
