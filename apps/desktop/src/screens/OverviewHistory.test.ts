import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearMocks } from "@tauri-apps/api/mocks";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BackendContext, keys } from "../api/queries";
import { feedSync } from "../api/syncDisplay";
import { IpcBackend } from "../api/tauri";
import { installFixture } from "../fixture";
import { FIXTURE_WALLET_ID as walletId } from "../fixture/scenarios";
import { Overview } from "./Overview";

vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const useSyncExternalStore: typeof react.useSyncExternalStore = (subscribe, get, server) => react.useSyncExternalStore(subscribe, get, server ?? get);
  return { ...react, default: { ...react, useSyncExternalStore }, useSyncExternalStore };
});

afterEach(() => {
  clearMocks();
  vi.unstubAllGlobals();
});

const RECENT_FILTER = { categories: [], text: null, sort: "newestFirst" as const };

async function renderOverview(configure: (client: QueryClient) => void | Promise<void>) {
  vi.stubGlobal("window", globalThis);
  const { world } = installFixture({ scenario: "empty-activity" });
  const backend = new IpcBackend("fixture");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnMount: false, retryOnMount: false } } });
  const balances = (await backend.balance(walletId))!;
  const sync = await backend.syncStatus();
  const wallets = await backend.listWallets();
  feedSync(backend, sync);
  client.setQueryData(keys.balance(walletId), balances);
  client.setQueryData(keys.sync, sync);
  client.setQueryData(keys.wallets, wallets);
  client.setQueryData(keys.scanHeight(walletId), sync.tipHeight);
  client.setQueryData(keys.history(walletId, RECENT_FILTER, 100), {
    pages: [{ rows: [], hasMore: false, nextCursor: null }],
    pageParams: [null],
  });
  client.setQueryData(keys.platformActivity(walletId), []);
  await configure(client);
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BackendContext.Provider, { value: backend }, createElement(Overview, { walletId, network: world.launch.network, onOpen: () => {} })),
    ),
  );
}

describe("Overview empty-history card with optional sources", () => {
  it("shows arriving (not empty) while Shielded history is still loading, and empty once it settles", async () => {
    const htmlLoading = await renderOverview((client) => {
      // Simulate an active, in-flight shieldedHistory query (isPending: true, fetchStatus: "fetching").
      void client.fetchQuery({
        queryKey: keys.shieldedHistory(walletId),
        queryFn: () => new Promise<never>(() => {}),
      });
    });
    expect(htmlLoading).toContain('data-testid="history-syncing"');
    expect(htmlLoading).not.toContain('data-testid="history-empty-receive"');

    const htmlSettled = await renderOverview((client) => {
      client.setQueryData(keys.shieldedHistory(walletId), []);
    });
    expect(htmlSettled).toContain('data-testid="history-empty-receive"');
    expect(htmlSettled).not.toContain('data-testid="history-syncing"');
  });

  it("shows the error state (not empty) when an optional history read failed", async () => {
    const htmlFailed = await renderOverview(async (client) => {
      await client
        .fetchQuery({
          queryKey: keys.shieldedHistory(walletId),
          queryFn: () => Promise.reject({ code: "internal", message: "shielded read failed", data: null }),
        })
        .catch(() => {});
    });
    expect(htmlFailed).toContain('data-testid="history-error"');
    expect(htmlFailed).toContain("shielded read failed");
    expect(htmlFailed).not.toContain('data-testid="history-empty-receive"');
  });
});
