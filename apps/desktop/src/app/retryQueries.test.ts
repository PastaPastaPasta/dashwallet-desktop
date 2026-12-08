// Scoped TanStack Query resets for React error boundaries: every retry must preserve open-seeded
// and event-fed queries that cannot be fetched back (pre-upgrade backup warning, in-flight lock
// drain, shell history gap, open network, lock status) while resetting the broken view's own cache.

import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { keys } from "../api/queries";
import { mnKeys } from "../masternodes/queries";
import {
  resetAppConnectQueries,
  resetMasternodeKeysQueries,
  resetNotificationsPopoverQueries,
  resetRootQueries,
  resetScreenQueries,
  resetTransferQueries,
  resetTxDetailQueries,
} from "./retryQueries";

function seededClient() {
  const client = new QueryClient();
  // Open-seeded and event-fed entries that cannot be fetched back.
  client.setQueryData(keys.network, { state: "unlocked", encrypted: true });
  client.setQueryData(keys.upgradeNotice, { kind: "upgradeWithoutBackup", text: "Back up now" });
  client.setQueryData(keys.lockDrain, { kind: "draining", inFlight: 2 });
  client.setQueryData(keys.historyGap, { gapBlocks: 500 });
  // Session / shell state.
  client.setQueryData(keys.lockStatus, { state: "unlocked", encrypted: true });
  client.setQueryData(keys.networkChoice, { firstRun: false, active: { kind: "testnet" } });
  client.setQueryData(keys.wallets, [{ walletId: "w1", name: "Main" }]);
  client.setQueryData(keys.lastLockReport, { flows: [] });
  client.setQueryData(keys.sync, { running: true });
  // View-scoped fetchable data.
  client.setQueryData(keys.balance("w1"), { confirmed: 100 });
  client.setQueryData(keys.balance("w2"), { confirmed: 200 });
  client.setQueryData(keys.coinsAll("w1"), [{ txid: "coin1" }]);
  client.setQueryData(keys.coinsAll("w2"), [{ txid: "coin2" }]);
  client.setQueryData(keys.historyAll("w1"), { pages: [{ rows: [{ txid: "tx1" }] }] });
  client.setQueryData(keys.historyAll("w2"), { pages: [{ rows: [{ txid: "tx2" }] }] });
  client.setQueryData(keys.dexOrders("w1"), [{ id: "ord1" }]);
  client.setQueryData(keys.dexOrders("w2"), [{ id: "ord2" }]);
  client.setQueryData(keys.dexAssets("w1"), { assets: [] });
  client.setQueryData(keys.txDetail("w1", "tx1"), { txid: "tx1" });
  client.setQueryData(keys.txDetail("w1", "tx2"), { txid: "tx2" });
  client.setQueryData(keys.events("w1", "id1"), { pages: [{ new: [], earlier: [] }] });
  client.setQueryData(keys.contactsAll("w1"), { sections: [] });
  client.setQueryData(keys.contactsAll("w2"), { sections: [] });
  client.setQueryData(keys.dashpayStatus("w1"), { state: "registered" });
  client.setQueryData(keys.identities("w1"), [{ identity: "id1" }]);
  client.setQueryData(keys.shieldedStatus("w1"), { held: [] });
  client.setQueryData(keys.shieldedStatus("w2"), { held: [] });
  client.setQueryData(keys.platformAddresses("w1"), [{ address: "tdash1a" }]);
  client.setQueryData(keys.platformAddresses("w2"), [{ address: "tdash1b" }]);
  client.setQueryData(keys.unread("w1", "id1"), 3);
  client.setQueryData(keys.requests("w1", "id1"), 1);
  client.setQueryData(mnKeys.keychain("w1", "owner", 0, 20), [{ index: 0 }]);
  client.setQueryData(mnKeys.list("w1"), { masternodes: [] });
  client.setQueryData(mnKeys.detail("w1", "protx1"), { proTxHash: "protx1" });
  client.setQueryData(["app-connect-owner", "w1", "owner1"], { names: ["yappr"] });
  return client;
}

function expectUnrefetchablePreserved(client: QueryClient) {
  expect(client.getQueryData(keys.network)).toBeDefined();
  expect(client.getQueryData(keys.upgradeNotice)).toEqual({ kind: "upgradeWithoutBackup", text: "Back up now" });
  expect(client.getQueryData(keys.lockDrain)).toEqual({ kind: "draining", inFlight: 2 });
  expect(client.getQueryData(keys.historyGap)).toEqual({ gapBlocks: 500 });
  expect(client.getQueryData(keys.lockStatus)).toBeDefined();
  expect(client.getQueryData(keys.networkChoice)).toBeDefined();
}

describe("retryQueries", () => {
  it("resetScreenQueries scopes to the active route and wallet while preserving unrefetchable and shell state", () => {
    const client = seededClient();
    resetScreenQueries(client, "activity", "w1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(keys.wallets)).toBeDefined();
    expect(client.getQueryData(keys.sync)).toBeDefined();
    expect(client.getQueryData(keys.lastLockReport)).toBeDefined();
    // Activity queries (including mainnet DEX orders) for w1 were reset; w2 and unrelated panels stayed intact.
    expect(client.getQueryData(keys.historyAll("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.txDetail("w1", "tx1"))).toBeUndefined();
    expect(client.getQueryData(keys.dexOrders("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.shieldedStatus("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w2"))).toBeDefined();
    expect(client.getQueryData(keys.dexOrders("w2"))).toBeDefined();
    expect(client.getQueryData(keys.shieldedStatus("w2"))).toBeDefined();
    expect(client.getQueryData(mnKeys.keychain("w1", "owner", 0, 20))).toBeDefined();
  });

  it("resetScreenQueries resets coins, DEX orders and contacts on Home and DEX assets on Pay while preserving other wallets", () => {
    const homeClient = seededClient();
    resetScreenQueries(homeClient, "home", "w1");
    expectUnrefetchablePreserved(homeClient);
    expect(homeClient.getQueryData(keys.coinsAll("w1"))).toBeUndefined();
    expect(homeClient.getQueryData(keys.dexOrders("w1"))).toBeUndefined();
    expect(homeClient.getQueryData(keys.contactsAll("w1"))).toBeUndefined();
    expect(homeClient.getQueryData(keys.coinsAll("w2"))).toBeDefined();
    expect(homeClient.getQueryData(keys.dexOrders("w2"))).toBeDefined();
    expect(homeClient.getQueryData(keys.contactsAll("w2"))).toBeDefined();

    const payClient = seededClient();
    resetScreenQueries(payClient, "pay", "w1");
    expectUnrefetchablePreserved(payClient);
    expect(payClient.getQueryData(keys.dexAssets("w1"))).toBeUndefined();
  });

  it("resetTxDetailQueries scopes to the failing transaction, contacts, shielded status, platform addresses, history and DEX orders while preserving session warnings", () => {
    const client = seededClient();
    resetTxDetailQueries(client, "w1", "tx1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(keys.txDetail("w1", "tx1"))).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.dexOrders("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.contactsAll("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.dashpayStatus("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.identities("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.shieldedStatus("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.platformAddresses("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.txDetail("w1", "tx2"))).toBeDefined();
    expect(client.getQueryData(keys.historyAll("w2"))).toBeDefined();
    expect(client.getQueryData(keys.dexOrders("w2"))).toBeDefined();
    expect(client.getQueryData(keys.contactsAll("w2"))).toBeDefined();
    expect(client.getQueryData(keys.shieldedStatus("w2"))).toBeDefined();
    expect(client.getQueryData(keys.platformAddresses("w2"))).toBeDefined();
  });

  it("resetNotificationsPopoverQueries resets the bell feed and contacts without dropping session state", () => {
    const client = seededClient();
    resetNotificationsPopoverQueries(client, "w1", "id1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(keys.events("w1", "id1"))).toBeUndefined();
    expect(client.getQueryData(keys.contactsAll("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.unread("w1", "id1"))).toBeUndefined();
    expect(client.getQueryData(keys.requests("w1", "id1"))).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w1"))).toBeDefined();
  });

  it("resetMasternodeKeysQueries resets keychain pages and masternode details without dropping session state", () => {
    const client = seededClient();
    resetMasternodeKeysQueries(client, "w1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(mnKeys.keychain("w1", "owner", 0, 20))).toBeUndefined();
    expect(client.getQueryData(mnKeys.list("w1"))).toBeUndefined();
    expect(client.getQueryData(mnKeys.detail("w1", "protx1"))).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w1"))).toBeDefined();
  });

  it("resetAppConnectQueries resets only the owner lookup for that wallet", () => {
    const client = seededClient();
    resetAppConnectQueries(client, "w1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(["app-connect-owner", "w1", "owner1"])).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w1"))).toBeDefined();
  });

  it("resetTransferQueries resets balance, shielded and platform queries for that wallet while preserving other wallets and shell state", () => {
    const client = seededClient();
    resetTransferQueries(client, "w1");

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(keys.balance("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.shieldedStatus("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.platformAddresses("w1"))).toBeUndefined();
    expect(client.getQueryData(keys.balance("w2"))).toBeDefined();
    expect(client.getQueryData(keys.platformAddresses("w2"))).toBeDefined();
  });

  it("resetRootQueries resets fetchable wallet/lock-report data while preserving upgradeNotice, lockDrain, historyGap, network and lockStatus", () => {
    const client = seededClient();
    resetRootQueries(client);

    expectUnrefetchablePreserved(client);
    expect(client.getQueryData(keys.wallets)).toBeUndefined();
    expect(client.getQueryData(keys.lastLockReport)).toBeUndefined();
    expect(client.getQueryData(keys.historyAll("w1"))).toBeUndefined();
  });
});
