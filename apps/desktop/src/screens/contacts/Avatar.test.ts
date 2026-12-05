import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import type { Backend } from "../../api/backend";
import type { AppError, AvatarSizeName, AvatarThumbnail, DashPayProfile } from "../../api/generated/types";
import { BackendContext } from "../../api/queries";
import { PictureScope, profileAvatarKey, profileKeys, type PictureScopeValue } from "../../dashpay/profileQueries";
import { Avatar, avatarShowsPicture } from "./Avatar";

const WALLET_ID = "a1".repeat(32);
const BOB_ID = "8GopLQQPjKr2gXjNEt9G8k2PzRZrdbBqQBNTCXV2DYiN";
const ALICE_ID = "4EfA9Jrvv3nnCFdSf7fad59851iiTRZ6Wcu6YVJ4iSeF";
const SAMPLE_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGOQKd3zHxkzkC4AAMqAJMErkdEyAAAAAElFTkSuQmCC";

function renderAvatar(
  node: ReactNode,
  opts: {
    scope?: PictureScopeValue | null;
    client?: QueryClient;
    dashpayAvatar?: Backend["dashpayAvatar"];
  } = {},
): string {
  const client = opts.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const backend = {
    dashpayAvatar: opts.dashpayAvatar ?? vi.fn(async () => null),
  } as unknown as Backend;
  const scope = opts.scope === undefined ? { walletId: WALLET_ID, others: true } : opts.scope;
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(BackendContext.Provider, { value: backend }, createElement(PictureScope.Provider, { value: scope }, node)),
    ),
  );
}

function seedAvatar(client: QueryClient, identity: string, size: AvatarSizeName, value: AvatarThumbnail | null) {
  client.setQueryData(profileKeys.avatar(WALLET_ID, identity, size), value);
}

describe("Avatar rendering and initials fallback", () => {
  it("renders a verified data: PNG for contact rows (small) and detail panes (large), never a remote URL", () => {
    const client = new QueryClient();
    seedAvatar(client, BOB_ID, "small", { png: SAMPLE_PNG, size: "small" });
    seedAvatar(client, BOB_ID, "large", { png: SAMPLE_PNG, size: "large" });

    const rowHtml = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID }), { client });
    expect(rowHtml).toContain('class="contact-avatar contact-avatar-row"');
    expect(rowHtml).toContain('data-picture=""');
    expect(rowHtml).toContain(`src="data:image/png;base64,${SAMPLE_PNG}"`);
    expect(rowHtml).not.toMatch(/src="https?:/i);

    const paneHtml = renderAvatar(createElement(Avatar, { letters: "BB", size: "pane", identity: BOB_ID }), { client });
    expect(paneHtml).toContain('class="contact-avatar contact-avatar-pane"');
    expect(paneHtml).toContain('data-picture=""');
    expect(paneHtml).toContain(`src="data:image/png;base64,${SAMPLE_PNG}"`);
  });

  it("falls back to initials when the contact has no avatar (null) or no identity", () => {
    const client = new QueryClient();
    seedAvatar(client, BOB_ID, "small", null);

    const nullHtml = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID }), { client });
    expect(nullHtml).toContain(">BB</span>");
    expect(nullHtml).not.toContain("<img");
    expect(nullHtml).not.toContain("data-picture");

    const noIdHtml = renderAvatar(createElement(Avatar, { letters: "C" }), { client });
    expect(noIdHtml).toContain(">C</span>");
    expect(noIdHtml).not.toContain("<img");
  });

  it("keeps a verified picture through transient refetch errors and drops it on hash_mismatch or profile avatar change", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const profileA: DashPayProfile = {
      displayName: "Bob Builder",
      publicMessage: null,
      avatarUrl: "https://example.test/bob-a.png",
      avatarHash: "aa".repeat(32),
      avatarFingerprint: "11".repeat(8),
      updatedAt: 1,
    };
    const keyA = profileAvatarKey(profileA);
    client.setQueryData(profileKeys.avatar(WALLET_ID, BOB_ID, "small", keyA), { png: SAMPLE_PNG, size: "small" });

    // Transient refetch errors (network/fetch or platform unavailable) keep the verified picture on screen.
    for (const code of ["avatar.fetch_failed", "platform.unavailable"] as const) {
      const err: AppError = { code, message: code, data: null };
      await client
        .fetchQuery({
          queryKey: profileKeys.avatar(WALLET_ID, BOB_ID, "small", keyA),
          queryFn: () => Promise.reject(err),
        })
        .catch(() => undefined);
      const html = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID, avatarKey: keyA }), { client });
      expect(html).toContain('data-picture=""');
      expect(html).toContain(`src="data:image/png;base64,${SAMPLE_PNG}"`);
    }

    // A hash_mismatch refetch error drops the cached picture back to initials immediately.
    const mismatch: AppError = { code: "avatar.hash_mismatch", message: "avatar hash mismatch", data: null };
    await client
      .fetchQuery({
        queryKey: profileKeys.avatar(WALLET_ID, BOB_ID, "small", keyA),
        queryFn: () => Promise.reject(mismatch),
      })
      .catch(() => undefined);
    const afterMismatch = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID, avatarKey: keyA }), { client });
    expect(afterMismatch).toContain(">BB</span>");
    expect(afterMismatch).not.toContain("<img");
    expect(afterMismatch).not.toContain("data-picture");

    // When the profile's avatar fields change, the old profile's verified picture is dropped.
    client.setQueryData(profileKeys.avatar(WALLET_ID, BOB_ID, "small", keyA), { png: SAMPLE_PNG, size: "small" });
    const profileB: DashPayProfile = {
      ...profileA,
      avatarUrl: "https://example.test/bob-b.png",
      avatarHash: "bb".repeat(32),
    };
    const keyB = profileAvatarKey(profileB);
    expect(keyB).not.toBe(keyA);
    const afterProfileChange = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID, avatarKey: keyB }), { client });
    expect(afterProfileChange).toContain(">BB</span>");
    expect(afterProfileChange).not.toContain("<img");
    expect(afterProfileChange).not.toContain("data-picture");
  });

  it("hides contact pictures when Load contact pictures is off or outside PictureScope, while keeping own pictures", () => {
    const client = new QueryClient();
    seedAvatar(client, BOB_ID, "small", { png: SAMPLE_PNG, size: "small" });
    seedAvatar(client, ALICE_ID, "small", { png: SAMPLE_PNG, size: "small" });

    const offContact = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID }), {
      client,
      scope: { walletId: WALLET_ID, others: false },
    });
    expect(offContact).toContain(">BB</span>");
    expect(offContact).not.toContain("<img");

    const offOwn = renderAvatar(createElement(Avatar, { letters: "A", identity: ALICE_ID, own: true }), {
      client,
      scope: { walletId: WALLET_ID, others: false },
    });
    expect(offOwn).toContain('data-picture=""');
    expect(offOwn).toContain(`src="data:image/png;base64,${SAMPLE_PNG}"`);

    const noScope = renderAvatar(createElement(Avatar, { letters: "BB", identity: BOB_ID }), { client, scope: null });
    expect(noScope).toContain(">BB</span>");
    expect(noScope).not.toContain("<img");
  });

  it("falls back to initials on empty or broken PNG payloads and recovers on a new valid PNG", () => {
    expect(avatarShowsPicture(null, null)).toBe(false);
    expect(avatarShowsPicture("", null)).toBe(false);
    expect(avatarShowsPicture(SAMPLE_PNG, null)).toBe(true);
    // Image onError marks the failing payload as broken so initials show instead.
    expect(avatarShowsPicture(SAMPLE_PNG, SAMPLE_PNG)).toBe(false);
    // A subsequent valid thumbnail replaces the broken one.
    expect(avatarShowsPicture("AAAA", SAMPLE_PNG)).toBe(true);

    const emptyPng = renderAvatar(createElement(Avatar, { letters: "E", png: "" }));
    expect(emptyPng).toContain(">E</span>");
    expect(emptyPng).not.toContain("<img");

    const nullPng = renderAvatar(createElement(Avatar, { letters: "E", png: null }));
    expect(nullPng).toContain(">E</span>");
    expect(nullPng).not.toContain("<img");
  });

  it("clips full-resolution 128/256 px thumbnails to the circular avatar frame in CSS", () => {
    const css = readFileSync(resolve(__dirname, "../../styles/app.css"), "utf8");
    expect(css).toMatch(/\.contact-avatar \{[^}]*grid-template:\s*minmax\(0,\s*1fr\)\s*\/\s*minmax\(0,\s*1fr\);[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.contact-avatar-img \{[^}]*min-width:\s*0;[^}]*min-height:\s*0;[^}]*object-fit:\s*cover;/s);
  });
});
