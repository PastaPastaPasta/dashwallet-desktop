import { secp256k1 } from "@noble/curves/secp256k1";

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

const HEX_32 = /^[0-9a-f]{64}$/;

function configuredId(name: string, value: string | undefined): string {
  const hex = (value ?? "").trim().toLowerCase();
  if (!HEX_32.test(hex)) {
    throw new Error(`Set ${name} in .env to a 32-byte hex id of a testnet App Connect contract or group.`);
  }
  return hex;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface AppConnectRequest {
  uri: string;
  appEphemeralSecretKey: Uint8Array;
}

/**
 * Builds a DashPay Connect v2 testnet request URI with a fresh secp256k1
 * ephemeral key pair for this request, and the app and group ids from
 * `VITE_APP_CONNECT_APP_ID` and `VITE_APP_CONNECT_GROUP_ID`.
 *
 * The secret key stays in memory with the caller; it is never logged or stored.
 * When `callbackUrl` is provided, appends `&cb=...` so the wallet can verify
 * that the callback host matches the WalletConnect session's peer origin.
 */
export function buildTestnetAppConnectRequest(
  label = "WC Test Dapp",
  callbackUrl?: string,
): AppConnectRequest {
  const appIdHex = configuredId("VITE_APP_CONNECT_APP_ID", import.meta.env.VITE_APP_CONNECT_APP_ID);
  const groupIdHex = configuredId("VITE_APP_CONNECT_GROUP_ID", import.meta.env.VITE_APP_CONNECT_GROUP_ID);
  const appEphemeralSecretKey = secp256k1.utils.randomSecretKey();
  const appEphemeralPubHex = bytesToHex(secp256k1.getPublicKey(appEphemeralSecretKey, true));
  const nowMs = BigInt(Date.now());
  const expiresMs = nowMs + 7n * 24n * 60n * 60n * 1000n;
  const labelBytes = Array.from(new TextEncoder().encode(label));

  const out: number[] = [];
  // Version byte = 2
  out.push(0x02);
  // 33-byte compressed app ephemeral public key
  out.push(...hexToBytes(appEphemeralPubHex));
  // 32-byte app id
  out.push(...hexToBytes(appIdHex));
  // Length-prefixed UTF-8 label
  writeVarUint(out, labelBytes.length);
  out.push(...labelBytes);

  // One HIGH group auth binding with 0.001 DASH (100_000_000 credits) budget.
  const binding: number[] = [];
  binding.push(BOUNDS_GROUP);
  binding.push(LEVEL_HIGH);
  binding.push(...hexToBytes(groupIdHex));
  writeU64BE(binding, 100_000_000n);
  writeU64BE(binding, expiresMs);
  writeTlv(out, TAG_AUTH_BINDING, binding);

  // Created-at timestamp TLV
  const createdPayload: number[] = [];
  writeU64BE(createdPayload, nowMs);
  writeTlv(out, TAG_CREATED_AT, createdPayload);

  const base = `dashpay://connect?v=2&n=t&r=${base64UrlEncode(new Uint8Array(out))}`;
  const trimmedCb = callbackUrl?.trim();
  const uri = trimmedCb ? `${base}&cb=${encodeURIComponent(trimmedCb)}` : base;
  return { uri, appEphemeralSecretKey };
}
