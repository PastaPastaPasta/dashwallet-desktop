import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Backend } from "../api/backend";
import type { IdentitySummary } from "../api/generated/IdentitySummary";
import type { LinkRoute } from "../api/generated/LinkRoute";
import type { NetworkInfo } from "../api/generated/NetworkInfo";
import { BackendContext } from "../api/queries";
import { ui } from "../app/ui";
import { MAX_IMAGE_BYTES } from "../contacts/add";
import { appError } from "../onboarding/testWorld";
import { ConnectAppSheet } from "../screens/dashpay/ConnectAppSheet";
import { ProfileHeader } from "../screens/dashpay/MyProfile";
import { ConnectedAppsCard } from "../screens/settings/ConnectedApps";
import { ConnectAppModel, openConnectLink, type ConnectAppApi } from "./connectApp";

vi.mock("../onboarding/model", async (original) => ({
  ...(await original<typeof import("../onboarding/model")>()),
  useModel: <M,>(m: M) => m,
}));

const initial = ui.get();

afterEach(() => {
  ui.set(initial);
  vi.unstubAllGlobals();
});

const VALID_LINK = "dashpay://connect?v=2&fixture=1";
const CONNECT_ROUTE: LinkRoute = { kind: "appConnect", linkId: "a99c0000000000000000000000000001", returnsTo: null };
const PAY_ROUTE: LinkRoute = {
  kind: "pay",
  uri: { address: "yN2e5A9c2B7f3D1e4H6j8K9m2P3q5R7s9T", amount: null, label: null, message: null },
  username: null,
};

function setup(over: Partial<ConnectAppApi> = {}) {
  const onOpened = vi.fn();
  const api: ConnectAppApi = {
    routeLink: vi.fn(async (_network: string, text: string): Promise<LinkRoute> => {
      if (text.trim() === VALID_LINK) return CONNECT_ROUTE;
      if (text.trim().startsWith("dash:")) return PAY_ROUTE;
      if (text.trim().startsWith("dashpay://connect")) return { kind: "rejected", reason: { kind: "connect", reason: "invalid" } };
      return { kind: "rejected", reason: { kind: "notALink" } };
    }),
    scanQrFile: vi.fn(async () => [VALID_LINK]),
    scanQrImage: vi.fn(async () => [VALID_LINK]),
    scanQrScreen: vi.fn(async () => [VALID_LINK]),
    cancelScreenScan: vi.fn(async () => null),
    ...over,
  };
  const model = new ConnectAppModel(api, "testnet", onOpened);
  return { api, model, onOpened };
}

describe("ConnectAppModel and openConnectLink", () => {
  it("routes a valid connect link through the same routeLink path and opens AppConnectSheet", async () => {
    const { api, model, onOpened } = setup();
    model.setText(`  ${VALID_LINK}  `);
    await model.submit();
    expect(api.routeLink).toHaveBeenCalledWith("testnet", `  ${VALID_LINK}  `);
    expect(ui.get().appConnect).toEqual({ linkId: CONNECT_ROUTE.linkId, returnsTo: null });
    expect(onOpened).toHaveBeenCalledOnce();
    expect(model.problem).toBeNull();
    expect(model.text).toBe("");
  });

  it("shows an inline error and stays open on a malformed connect link", async () => {
    const { model, onOpened } = setup();
    model.setText("dashpay://connect?broken=1");
    await model.submit();
    expect(model.problem).toBe("This sign-in request can't be read. Ask the app for a new one.");
    expect(onOpened).not.toHaveBeenCalled();
    expect(ui.get().appConnect).toBeNull();
  });

  it("rejects non-connect links (like payment URIs) without navigating away", async () => {
    const { model, onOpened } = setup();
    ui.set({ route: "settings" });
    model.setText("dash:yN2e5A9c2B7f3D1e4H6j8K9m2P3q5R7s9T");
    await model.submit();
    expect(model.problem).toBe("This isn't an app sign-in link. Paste a dashpay://connect link from the app.");
    expect(onOpened).not.toHaveBeenCalled();
    expect(ui.get().route).toBe("settings");
    expect(ui.get().appConnect).toBeNull();
  });

  it("rejects gibberish text as not a valid link", async () => {
    const { api } = setup();
    const why = await openConnectLink(api, "testnet", "not a link at all");
    expect(why).toBe("This is not a link DashPay Desktop can open");
    expect(ui.get().appConnect).toBeNull();
  });

  it("pastes clipboard text into the field and reports empty or unreadable clipboards", async () => {
    const { model } = setup();
    await model.pasteFromClipboard(async () => `  ${VALID_LINK}\n`);
    expect(model.text).toBe(VALID_LINK);
    expect(model.problem).toBeNull();

    await model.pasteFromClipboard(async () => "   ");
    expect(model.problem).toBe("Your clipboard is empty.");

    await model.pasteFromClipboard(async () => {
      throw new Error("denied");
    });
    expect(model.problem).toBe("Couldn't read the clipboard. Paste the link into the field instead.");
  });

  it("decodes a scanned QR image file and routes its connect link", async () => {
    const { api, model, onOpened } = setup({
      scanQrImage: vi.fn(async () => ["dash:yN2e5A9c2B7f3D1e4H6j8K9m2P3q5R7s9T", VALID_LINK]),
    });
    const bytes = new TextEncoder().encode("img");
    await model.imageFile({ size: bytes.byteLength, arrayBuffer: async () => bytes.buffer });
    expect(api.scanQrImage).toHaveBeenCalledWith("aW1n");
    expect(onOpened).toHaveBeenCalledOnce();
    expect(ui.get().appConnect).toEqual({ linkId: CONNECT_ROUTE.linkId, returnsTo: null });
  });

  it("refuses an oversized QR image without calling the decoder", async () => {
    const { api, model, onOpened } = setup();
    await model.imageFile({ size: MAX_IMAGE_BYTES + 1, arrayBuffer: async () => new ArrayBuffer(0) });
    expect(api.scanQrImage).not.toHaveBeenCalled();
    expect(model.problem).toContain("too large");
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("shows a clear error when a scanned QR contains no connect link", async () => {
    const { model, onOpened } = setup({
      scanQrFile: vi.fn(async () => ["dash:yN2e5A9c2B7f3D1e4H6j8K9m2P3q5R7s9T"]),
    });
    await model.openImage();
    expect(model.problem).toBe("This isn't an app sign-in link. Paste a dashpay://connect link from the app.");
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("leaves the sheet idle when Open Image or Scan Screen is cancelled", async () => {
    const { model, onOpened } = setup({
      scanQrFile: vi.fn(async () => null),
      scanQrScreen: vi.fn(async () => null),
    });
    await model.openImage();
    expect(model.scan).toBe("idle");
    expect(model.problem).toBeNull();
    await model.screen();
    expect(model.scan).toBe("idle");
    expect(onOpened).not.toHaveBeenCalled();
  });

  it("reports QR decoder errors cleanly", async () => {
    const { model } = setup({
      scanQrFile: vi.fn(async () => {
        throw appError("app.no_qr_code");
      }),
    });
    await model.openImage();
    expect(model.problem).toBe("No QR code was found in this image.");
  });
});

describe("Connect an app entries and sheet markup", () => {
  const network: NetworkInfo = {
    kind: "testnet",
    dirName: "testnet",
    unitName: "tDASH",
  };
  const identity: IdentitySummary = {
    identity: "4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF",
    index: 0,
    names: ["alice"],
    mainName: "alice",
    namesUpdating: false,
    namesCheck: null,
    isMain: true,
    balance: "100000000000",
    balanceAsOf: null,
    balanceStale: false,
    hasDashpayKeys: true,
    profile: null,
    unverified: false,
    creditLevel: null,
  };

  function renderWithProviders(el: ReturnType<typeof createElement>) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(BackendContext.Provider, { value: {} as Backend }, el),
      ),
    );
  }

  it("renders Connect an app entry in Settings ▸ Connected Apps", () => {
    const html = renderWithProviders(createElement(ConnectedAppsCard, { walletId: "w", network, identity }));
    expect(html).toContain('data-testid="connected-apps-connect"');
    expect(html).toContain("Connect an app");
  });

  it("renders Connect an app entry on My Profile", () => {
    const html = renderWithProviders(createElement(ProfileHeader, { main: identity, contest: null, walletId: "w", network: "testnet", onEdit: () => undefined }));
    expect(html).toContain('data-testid="profile-connect-app"');
    expect(html).toContain("Connect an app");
  });

  it("renders the ConnectAppSheet with Paste, QR scan, and return-link explanation", () => {
    const html = renderWithProviders(createElement(ConnectAppSheet, { network: "testnet", onClose: () => undefined }));
    expect(html).toContain('data-testid="connect-app-sheet"');
    expect(html).toContain('data-testid="connect-app-input"');
    expect(html).toContain('data-testid="connect-app-paste"');
    expect(html).toContain('data-testid="connect-app-scan-image"');
    expect(html).toContain("can&#x27;t send you back to the app automatically");
  });
});
