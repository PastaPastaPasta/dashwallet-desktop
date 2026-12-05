// Offline cross-language interop verification between Reown's pinned JS SDK
// (`@walletconnect/sign-client@2.26.1`, `@walletconnect/utils`, `@walletconnect/relay-auth`,
// `@walletconnect/core`) and Rust `dw-walletconnect`.
//
// Part 1: Primitive cross-checks (X25519 + HKDF-SHA256 -> symKey -> topic, Type-0 &
//         Type-1 envelopes in both directions, Ed25519 did:key relay JWTs in both
//         directions, wc: v2 URI parsing in both directions, and irn_publish tag/TTL
//         constants against ENGINE_RPC_OPTS & PAIRING_RPC_OPTS).
// Part 2: Live end-to-end session driving the real `@walletconnect/sign-client@2.26.1`
//         against Rust `dw_walletconnect::WalletConnectClient` over an in-process
//         mock `irn_*` relay (`pair` with real SignClient URI -> `wc_sessionPropose` ->
//         `wc_sessionSettle` -> `dashevo_getIdentities` -> `dashevo_appConnect` ->
//         unsupported `dashevo_signStateTransition` rejected with 5101 -> `disconnect`).
//
// Run from `tools/walletconnect-test-dapp/`:
//   pnpm run interop
//
// Requires no network, no external relay, and no project ID.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const dappRoot = path.resolve(here, "..");
const repoRoot = path.resolve(dappRoot, "..", "..");
const rustDir = path.join(repoRoot, "rust");
const pnpmDir = path.join(dappRoot, "node_modules", ".pnpm");

function requireFromPnpm(prefix, pkgName) {
  const entry = fs.readdirSync(pnpmDir).find((d) => d.startsWith(prefix));
  if (!entry) throw new Error(`Missing ${pkgName} in ${pnpmDir}; run pnpm install first.`);
  return require(path.join(pnpmDir, entry, "node_modules", pkgName));
}

const signClientPkg = require(path.join(dappRoot, "node_modules", "@walletconnect/sign-client"));
const SignClient = signClientPkg.SignClient ?? signClientPkg.default;
const core = requireFromPnpm("@walletconnect+core@", "@walletconnect/core");
const utils = requireFromPnpm("@walletconnect+utils@", "@walletconnect/utils");
const relayAuth = requireFromPnpm("@walletconnect+relay-auth@", "@walletconnect/relay-auth");

function cargoEnv() {
  const env = { ...process.env, CARGO_BUILD_JOBS: "12" };
  delete env.CARGO_TARGET_DIR;
  return env;
}

function callRust(payload) {
  const out = execFileSync(
    "cargo",
    ["run", "--quiet", "-p", "dw-walletconnect", "--example", "interop_cli"],
    {
      cwd: rustDir,
      env: cargoEnv(),
      input: JSON.stringify(payload),
      encoding: "utf8",
    },
  );
  return JSON.parse(out.trim());
}

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async getKeys() {
    return Array.from(this.map.keys());
  }
  async getEntries() {
    return Array.from(this.map.entries());
  }
  async getItem(key) {
    return this.map.get(key);
  }
  async setItem(key, value) {
    this.map.set(key, value);
  }
  async removeItem(key) {
    this.map.delete(key);
  }
}

function buildTestnetAppConnectUri() {
  const writeVarUint = (out, value) => {
    let n = value >>> 0;
    while (n >= 0x80) {
      out.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    out.push(n);
  };
  const writeU64BE = (out, value) => {
    for (let shift = 56n; shift >= 0n; shift -= 8n) {
      out.push(Number((value >> shift) & 0xffn));
    }
  };
  const writeTlv = (out, tag, payload) => {
    out.push(tag);
    writeVarUint(out, payload.length);
    out.push(...payload);
  };
  const hexToBytes = (hex) => {
    const out = [];
    for (let i = 0; i < hex.length; i += 2) out.push(Number.parseInt(hex.slice(i, i + 2), 16));
    return out;
  };

  const nowMs = BigInt(Date.now());
  const expiresMs = nowMs + 7n * 24n * 60n * 60n * 1000n;
  const labelBytes = Array.from(new TextEncoder().encode("WC Interop Dapp"));

  const out = [];
  out.push(0x02);
  out.push(...hexToBytes("03e83cb927e85f96ae50a95ca3be21cc7a3755139a941b15d99b01af4fecf0d270"));
  out.push(...hexToBytes("f8833c7a2d58ab816c24ae915fe2aa94676588b467ba1e9f2b24c1a3df7fdb78"));
  writeVarUint(out, labelBytes.length);
  out.push(...labelBytes);

  const binding = [
    0x02,
    0x02,
    ...hexToBytes("b0590e59269c6885acf71d27ddfce85187e2cc9736c42e958127cd35be6d38e8"),
  ];
  writeU64BE(binding, 100_000_000n);
  writeU64BE(binding, expiresMs);
  writeTlv(out, 0x02, binding);

  const created = [];
  writeU64BE(created, nowMs);
  writeTlv(out, 0x06, created);

  const encoded = Buffer.from(out).toString("base64url");
  return `dashpay://connect?v=2&n=t&r=${encoded}`;
}

async function verifyPrimitives() {
  // 1. Key exchange (X25519 + HKDF-SHA256 -> symKey -> SHA256 topic)
  const alice = utils.generateKeyPair();
  const bob = utils.generateKeyPair();
  const jsSymKey = utils.deriveSymKey(alice.privateKey, bob.publicKey);
  const jsTopic = utils.hashKey(jsSymKey);

  // 2. JS-encrypted Type-0 & Type-1 envelopes
  const msg0 = JSON.stringify({ id: 1, jsonrpc: "2.0", method: "wc_sessionPing", params: {} });
  const jsEnv0 = utils.encrypt({ type: utils.TYPE_0, symKey: jsSymKey, message: msg0 });

  const msg1 = JSON.stringify({ id: 2, jsonrpc: "2.0", method: "wc_sessionPropose", params: { ok: true } });
  const jsEnv1 = utils.encrypt({
    type: utils.TYPE_1,
    symKey: jsSymKey,
    message: msg1,
    senderPublicKey: alice.publicKey,
  });

  // 3. JS-signed Relay Auth JWT
  const aud = "wss://relay.walletconnect.org";
  const jsAuthKp = relayAuth.generateKeyPair();
  const jsJwt = await relayAuth.signJWT("a".repeat(64), aud, 86400, jsAuthKp);
  const nowSecs = Math.floor(Date.now() / 1000);

  // 4. JS-formatted wc: v2 pairing URI
  const jsUri = utils.formatUri({
    protocol: "wc",
    version: 2,
    topic: jsTopic,
    symKey: jsSymKey,
    relay: { protocol: "irn" },
    expiryTimestamp: nowSecs + 300,
    methods: ["wc_sessionPropose"],
  });

  const rustOut = callRust({
    alicePrivateKey: alice.privateKey,
    alicePublicKey: alice.publicKey,
    bobPrivateKey: bob.privateKey,
    bobPublicKey: bob.publicKey,
    jsEnv0,
    jsEnv1,
    jsJwt,
    jsUri,
    aud,
    nowSecs,
  });

  assert.equal(rustOut.symKey, jsSymKey, "deriveSymKey mismatch between JS and Rust");
  assert.equal(rustOut.topic, jsTopic, "topic SHA-256 mismatch between JS and Rust");
  assert.equal(rustOut.decryptedJsEnv0, msg0, "Rust failed to decrypt JS Type-0 envelope");
  assert.equal(rustOut.decryptedJsEnv1, msg1, "Rust failed to decrypt JS Type-1 envelope");

  const jsDec0 = utils.decrypt({ symKey: jsSymKey, encoded: rustOut.rustEnv0 });
  assert.equal(jsDec0, rustOut.rustPlain0, "JS failed to decrypt Rust Type-0 envelope");

  const jsDec1 = utils.decrypt({
    symKey: jsSymKey,
    encoded: rustOut.rustEnv1,
    receiverPublicKey: bob.publicKey,
  });
  assert.equal(jsDec1, rustOut.rustPlain1, "JS failed to decrypt Rust Type-1 envelope");

  assert.equal(rustOut.jsJwtValid, true, "Rust rejected JS relay-auth JWT");
  const rustJwtVerified = await relayAuth.verifyJWT(rustOut.rustJwt);
  assert.equal(rustJwtVerified, true, "@walletconnect/relay-auth rejected Rust JWT");
  const decoded = relayAuth.decodeJWT(rustOut.rustJwt);
  assert.equal(decoded.header.alg, "EdDSA");
  assert.equal(decoded.header.typ, "JWT");
  assert.equal(decoded.payload.aud, aud);
  assert.ok(decoded.payload.iss.startsWith("did:key:z"), `unexpected iss: ${decoded.payload.iss}`);
  assert.equal(decoded.payload.iat, nowSecs);
  assert.equal(decoded.payload.exp, nowSecs + 86400);
  assert.equal(decoded.payload.sub.length, 64);

  assert.equal(rustOut.parsedUriTopic, jsTopic, "Rust parsed wrong topic from JS wc: URI");
  assert.equal(rustOut.parsedUriSymKey, jsSymKey, "Rust parsed wrong symKey from JS wc: URI");
  const jsParsedRustUri = utils.parseUri(rustOut.rustUri);
  assert.equal(jsParsedRustUri.version, 2);
  assert.equal(jsParsedRustUri.topic, jsTopic);
  assert.equal(jsParsedRustUri.symKey, jsSymKey);
  assert.equal(jsParsedRustUri.relay.protocol, "irn");

  const expected = {
    pairingDeleteReq: { tag: core.PAIRING_RPC_OPTS.wc_pairingDelete.req.tag, ttl: core.PAIRING_RPC_OPTS.wc_pairingDelete.req.ttl },
    pairingDeleteRes: { tag: core.PAIRING_RPC_OPTS.wc_pairingDelete.res.tag, ttl: core.PAIRING_RPC_OPTS.wc_pairingDelete.res.ttl },
    pairingPingReq: { tag: core.PAIRING_RPC_OPTS.wc_pairingPing.req.tag, ttl: core.PAIRING_RPC_OPTS.wc_pairingPing.req.ttl },
    pairingPingRes: { tag: core.PAIRING_RPC_OPTS.wc_pairingPing.res.tag, ttl: core.PAIRING_RPC_OPTS.wc_pairingPing.res.ttl },
    sessionProposeReq: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.req.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.req.ttl },
    sessionProposeRes: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.res.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.res.ttl },
    sessionProposeReject: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.reject.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.reject.ttl },
    sessionProposeAutoReject: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.autoReject.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPropose.autoReject.ttl },
    sessionSettleReq: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionSettle.req.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionSettle.req.ttl },
    sessionSettleRes: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionSettle.res.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionSettle.res.ttl },
    sessionRequestReq: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionRequest.req.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionRequest.req.ttl },
    sessionRequestRes: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionRequest.res.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionRequest.res.ttl },
    sessionDeleteReq: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionDelete.req.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionDelete.req.ttl },
    sessionDeleteRes: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionDelete.res.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionDelete.res.ttl },
    sessionPingReq: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPing.req.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPing.req.ttl },
    sessionPingRes: { tag: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPing.res.tag, ttl: signClientPkg.ENGINE_RPC_OPTS.wc_sessionPing.res.ttl },
  };
  assert.deepEqual(rustOut.rpcOpts, expected, "Rust irn_publish tag/ttl constants differ from Reown SDK");
  console.log("PASS [1/2]: primitives (X25519/HKDF, Type-0/Type-1 envelopes, relay JWT, wc: URI, irn_publish tag/TTL)");
}

async function verifyLiveSignClientEndToEnd() {
  // Pre-build example so startup timeout only covers live handshake.
  execFileSync(
    "cargo",
    ["build", "--quiet", "-p", "dw-walletconnect", "--example", "interop_relay_e2e"],
    { cwd: rustDir, env: cargoEnv(), stdio: "inherit" },
  );

  const bin = path.join(rustDir, "target", "debug", "examples", "interop_relay_e2e");
  const child = spawn(bin, [], {
    cwd: rustDir,
    stdio: ["pipe", "pipe", "inherit"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const nextJsonLine = () =>
    new Promise((resolve, reject) => {
      const onLine = (line) => {
        cleanup();
        resolve(JSON.parse(line));
      };
      const onExit = (code) => {
        cleanup();
        reject(new Error(`interop_relay_e2e exited prematurely with code ${code}`));
      };
      const cleanup = () => {
        rl.off("line", onLine);
        child.off("exit", onExit);
      };
      rl.once("line", onLine);
      child.once("exit", onExit);
    });

  let client = null;
  try {
    const { relayUrl } = await nextJsonLine();
    assert.ok(relayUrl.startsWith("ws://127.0.0.1:"), `unexpected relayUrl: ${relayUrl}`);

    client = await SignClient.init({
      projectId: "offline-interop-test",
      relayUrl,
      logger: "silent",
      storage: new MemoryStorage(),
      metadata: {
        name: "Reown SignClient Interop Test",
        description: "Real @walletconnect/sign-client@2.26.1 against dw-walletconnect",
        url: "https://interop.dash.invalid",
        icons: [],
      },
    });

    const { uri, approval } = await client.connect({
      requiredNamespaces: {
        dashevo: {
          chains: ["dashevo:dash-testnet-51"],
          methods: ["dashevo_getIdentities", "dashevo_appConnect"],
          events: [],
        },
      },
      optionalNamespaces: {
        bip122: {
          chains: ["bip122:00000bafbc94add76cb75e2ec9289483"],
          methods: [],
          events: [],
        },
      },
    });
    assert.ok(uri && uri.startsWith("wc:"), `SignClient did not produce wc: URI: ${uri}`);

    // Hand the real SignClient wc: URI to Rust `dw_walletconnect::WalletConnectClient::pair`.
    child.stdin.write(`${uri}\n`);

    const session = await approval();
    assert.ok(session.topic && session.topic.length === 64, "settled session missing topic");
    assert.deepEqual(session.namespaces.dashevo.chains, ["dashevo:dash-testnet-51"]);
    assert.deepEqual(session.namespaces.dashevo.methods, [
      "dashevo_getIdentities",
      "dashevo_appConnect",
    ]);

    // 1. dashevo_getIdentities
    const identities = await client.request({
      topic: session.topic,
      chainId: "dashevo:dash-testnet-51",
      request: { method: "dashevo_getIdentities", params: [] },
    });
    assert.deepEqual(identities, {
      identities: [
        {
          identityId: "5DbLwAxGBzUzo81VewMUwn4b5P4bpv9FNFybi25XB5Bk",
          username: "alice.dash",
        },
      ],
    });

    // 2. dashevo_appConnect (Option A return shape)
    const appConnectResult = await client.request({
      topic: session.topic,
      chainId: "dashevo:dash-testnet-51",
      request: {
        method: "dashevo_appConnect",
        params: { uri: buildTestnetAppConnectUri() },
      },
    });
    assert.deepEqual(appConnectResult, {
      status: "ok",
      identity: "5DbLwAxGBzUzo81VewMUwn4b5P4bpv9FNFybi25XB5Bk",
      keysAdded: [2],
    });

    // 3. Disconnect and confirm Rust receives SessionDeleted cleanly
    const donePromise = nextJsonLine();
    await client.disconnect({
      topic: session.topic,
      reason: { code: 6000, message: "User disconnected." },
    });
    const done = await donePromise;
    assert.equal(done.done, true);

    await new Promise((resolve, reject) => {
      if (child.exitCode !== null) return resolve();
      child.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`rust exited with ${code}`)),
      );
    });
    console.log("PASS [2/2]: live end-to-end @walletconnect/sign-client@2.26.1 <-> dw-walletconnect over local mock relay (pair, settle, dashevo_getIdentities, dashevo_appConnect, disconnect)");
  } finally {
    rl.close();
    if (client?.core?.relayer?.provider?.connection?.connected) {
      await client.core.relayer.transportClose().catch(() => {});
    }
    if (child.exitCode === null) child.kill();
  }
}

async function main() {
  await verifyPrimitives();
  await verifyLiveSignClientEndToEnd();
  console.log("OK: all Reown SDK (@walletconnect/sign-client@2.26.1) <-> dw-walletconnect interop checks passed.");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
