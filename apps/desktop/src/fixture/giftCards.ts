// dw-fixture-module: never in a production build (vite.config.ts, noFixtureModules).
import type { AppError, BitrefillAccount, BitrefillMerchant, BitrefillMerchantDetails, BitrefillOrder, CardsRelayAccount, CardsRelayCard, CardsRelayMerchant, CardsRelayOrder, CtxAccount, CtxMerchant, CtxOrder, GiftAccount, GiftOrder, GiftStoredAccount } from "../api/generated/types";
import { HUDSON_MARKET_LOGO } from "./explore";
import type { Handlers } from "./handlers";
import type { World } from "./scenarios";

const ADDRESS = "Xs6DNcUzKPYSvDDxpwFdDpGk4kNqhnUQ1T";
const VALUES = [2500, 5000, 10000];
const BRANDS = [{ id: "45", name: "Hudson Market" }, { id: "88", name: "Pagebound Books" }];
/** Each brand's own drawn logo (plainly made up); a brand without one shows its initials. */
const LOGOS: Record<string, string> = {
  hudson: HUDSON_MARKET_LOGO,
  coffee: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAAPFBMVEVrPyRsQSZ/Vzycel+8oYbZw6js2r/z48i3m4CBWj/TvKFvRSqKZUrr2r/Ir5SbeV54TjPu3cKvkXbgzLGaeNGMAAAA90lEQVRYw+2W2RKDIAxFEZfgBoj//6+d9kFDGxbnPnWG8+glkSxAlGo0GgU63Q/jRNM49Lp7bq4NcYx+Zj4v9M0y15uvhiTMWrt7SlEXx0ZpNtC+xoOmPKUoVipRyKQpOjBZ+zlau1vnlXd2j75m+4H3zxGuz+HgHVWZwTNSzro8mpR95CGdhY7t/0dkUSTPJosg/IihIob+zr+g8lpYuRTDvUBQbbmY4yU7QXWRA+kXarpkL6g+7kjJQV5VZQfwDuAcwFWA+wDuRPgswKcRvw/gGwm/E+FbGX8X4JcJfxvx1xmfD/AJRcEz0icObEp7A86JjcZ/8QI15R9ruDa2LAAAAABJRU5ErkJggg==",
  arcade: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAAADFBMVEU7H2v/T6P/0j8/0+ARe8bkAAAAQUlEQVRYw+3TMQoAMAgEQZP7/5/TXiMcqQR3SsG1sgrASMfZ/DoCBJYFZOKA84DSJQIEZgTU6J4svkqAwLYAgF8PlLYGkVf+JDQAAAAASUVORK5CYII=",
};
const IN_STOCK = BRANDS[0];
const CTX_MERCHANTS: CtxMerchant[] = [
  { id: "ctx-1", name: "Hudson Market", values: [], min: 500, max: 25_000, wholeDollarsOnly: false, discountBps: 500, hasLogo: true },
  { id: "ctx-2", name: "Corner Roast Coffee", values: [1000, 2500, 5000], min: null, max: null, wholeDollarsOnly: false, discountBps: 650, hasLogo: true },
];
const CARDSRELAY_MERCHANTS: CardsRelayMerchant[] = [
  { id: "cr-groceries-range", name: "Fixture Groceries", values: [], min: 500, max: 20_000, wholeDollarsOnly: false, discountBps: 400, hasLogo: true, delayed: false, range: true },
  { id: "cr-barcode-fixed", name: "Fixture Barcode", values: [1000, 2500], min: null, max: null, wholeDollarsOnly: false, discountBps: 70, hasLogo: false, delayed: false, range: false },
  { id: "cr-premium-fixed", name: "Fixture Premium", values: [1000, 2500], min: null, max: null, wholeDollarsOnly: false, discountBps: -150, hasLogo: false, delayed: true, range: false },
];
const BITREFILL_CATALOG: Record<string, BitrefillMerchant[]> = {
  US: [
    { id: "fixture-groceries-usa", name: "Hudson Market USA", country: "US", currency: "USD", inStock: true },
    { id: "steam-usa", name: "Pixel Arcade USA", country: "US", currency: "USD", inStock: true },
  ],
  DE: [
    { id: "amazon_de-germany", name: "Amazon.de Germany", country: "DE", currency: "EUR", inStock: true },
    { id: "rewe-germany", name: "REWE Germany", country: "DE", currency: "EUR", inStock: true },
  ],
  GB: [
    { id: "amazon_co_uk-uk", name: "Amazon.co.uk UK", country: "GB", currency: "GBP", inStock: true },
  ],
  JP: [
    { id: "amazon_jp-japan", name: "Amazon.co.jp Japan", country: "JP", currency: "JPY", inStock: true },
    { id: "rakuten-japan", name: "楽天ポイント", country: "JP", currency: "JPY", inStock: true },
  ],
};
const BITREFILL_DETAILS: Record<string, BitrefillMerchantDetails> = {
  "fixture-groceries-usa": {
    id: "fixture-groceries-usa",
    name: "Hudson Market USA",
    country: "US",
    currency: "USD",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "10", faceMinor: 1000, paymentMinor: 1050 },
      { packageValue: "50", faceMinor: 5000, paymentMinor: 5250 },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Redeem at Hudson Market checkout.",
  },
  "steam-usa": {
    id: "steam-usa",
    name: "Pixel Arcade USA",
    country: "US",
    currency: "USD",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "20", faceMinor: 2000, paymentMinor: 2000 },
      { packageValue: "50", faceMinor: 5000, paymentMinor: 5000 },
      { packageValue: "100", faceMinor: 10_000, paymentMinor: 10_000 },
    ],
    minMinor: 1500,
    maxMinor: 25_000,
    stepMinor: 100,
    instructions: "Cashier, please scan the QR code.",
  },
  "amazon_de-germany": {
    id: "amazon_de-germany",
    name: "Amazon.de Germany",
    country: "DE",
    currency: "EUR",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "10", faceMinor: 1000, paymentMinor: 1050 },
      { packageValue: "25", faceMinor: 2500, paymentMinor: 2625 },
      { packageValue: "50", faceMinor: 5000, paymentMinor: 5250 },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Go to amazon.de/einloesen and enter your gift card code.",
  },
  "rewe-germany": {
    id: "rewe-germany",
    name: "REWE Germany",
    country: "DE",
    currency: "EUR",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "25", faceMinor: 2500, paymentMinor: 2500 },
      { packageValue: "50", faceMinor: 5000, paymentMinor: 5000 },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Show the voucher code at any REWE checkout in Germany.",
  },
  "amazon_co_uk-uk": {
    id: "amazon_co_uk-uk",
    name: "Amazon.co.uk UK",
    country: "GB",
    currency: "GBP",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "25", faceMinor: 2500, paymentMinor: 2550 },
      { packageValue: "50", faceMinor: 5000, paymentMinor: 5100 },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Redeem at amazon.co.uk.",
  },
  "amazon_jp-japan": {
    id: "amazon_jp-japan",
    name: "Amazon.co.jp Japan",
    country: "JP",
    currency: "JPY",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "1000", faceMinor: 100_000, paymentMinor: null },
      { packageValue: "5000", faceMinor: 500_000, paymentMinor: null },
      { packageValue: "10000", faceMinor: 1_000_000, paymentMinor: null },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Redeem at amazon.co.jp.",
  },
  "rakuten-japan": {
    id: "rakuten-japan",
    name: "楽天ポイント",
    country: "JP",
    currency: "JPY",
    inStock: true,
    supportsDash: true,
    packages: [
      { packageValue: "1000", faceMinor: 100_000, paymentMinor: null },
      { packageValue: "3000", faceMinor: 300_000, paymentMinor: null },
    ],
    minMinor: null,
    maxMinor: null,
    stepMinor: null,
    instructions: "Redeem with Rakuten Point.",
  },
};
const fail = (message: string): AppError => ({ code: "invalid_argument", message, data: null });
/** The network fee the fixture's Pay step would add to a gift card payment, in duffs. */
const PAY_FEE = 226;

/** dw-app's refusal of a quote the wallet can't pay with its fee: the order is not kept. */
function checkAffordable(world: World, walletId: string, duffs: number): void {
  const coins = world.wallets.find((w) => w.summary.walletId === walletId)?.coins ?? [];
  const available = coins.filter((c) => c.spendable && !c.reserved && !c.userLocked).reduce((n, c) => n + c.amount, 0);
  if (available >= duffs + PAY_FEE) return;
  throw { code: "send.amount_exceeds_balance", message: "fixture: amount exceeds balance", data: { kind: "duffs", needed: duffs + PAY_FEE, available } } satisfies AppError;
}
const PAID_DELETE = "A payment was recorded for this gift card order. Delete it once it is complete or cancelled.";
type Wallet = { account: GiftAccount; accounts: GiftStoredAccount[] };
type CtxState = { account: CtxAccount; pendingEmail: string | null; orders: (CtxOrder & { walletId: string; paid: boolean; redeemHost: string | null })[]; drafts: Map<number, string>; nextOrderId: number };
/** CTX's account and orders as the app's store keeps them, so a relaunch finds them again. */
export type CtxSaved = Omit<CtxState, "drafts">;
type BitrefillState = {
  accounts: Map<string, BitrefillAccount>;
  orders: (BitrefillOrder & { walletId: string; paid: boolean; instructions: string | null; claimHost: string | null })[];
  drafts: Map<number, string>;
  nextOrderId: number;
};
const states = new WeakMap<World, { wallets: Map<string, Wallet>; orders: (GiftOrder & { walletId: string; paid: boolean })[]; drafts: Map<number, string>; nextOrderId: number }>();
const ctxStates = new WeakMap<World, CtxState>();
type CardsRelayState = { account: CardsRelayAccount; pendingEmail: string | null; orders: (CardsRelayOrder & { walletId: string; paid: boolean })[]; drafts: Map<number, string>; nextOrderId: number };
const cardsrelayStates = new WeakMap<World, CardsRelayState>();
const bitrefillStates = new WeakMap<World, BitrefillState>();

function giftCards(world: World) {
  if (world.launch.network.kind !== "mainnet" || !world.settings.ui.giftCardsNetworks.includes("mainnet")) {
    throw fail("Enable experimental PiggyCards gift cards on mainnet first.");
  }
  let state = states.get(world);
  if (!state) {
    state = { wallets: new Map(), orders: [], drafts: new Map(), nextOrderId: 1 };
    states.set(world, state);
  }
  return state;
}

function walletOf(world: World, walletId: string): Wallet {
  const wallets = giftCards(world).wallets;
  let wallet = wallets.get(walletId);
  if (!wallet) {
    wallet = { account: { kind: "signedOut" }, accounts: [] };
    wallets.set(walletId, wallet);
  }
  return wallet;
}

function signedIn(world: World, walletId: string) {
  if (walletOf(world, walletId).account.kind !== "signedIn") throw fail("Sign in to PiggyCards first.");
  return giftCards(world);
}

function activate(wallet: Wallet, email: string): GiftAccount {
  wallet.accounts = [...wallet.accounts.filter((a) => a.email !== email).map((a) => ({ ...a, active: false })),
    { id: `fixture-${email}`, email, active: true }];
  return (wallet.account = { kind: "signedIn", email });
}

export function giftCardsHandlers(send: Handlers): Handlers {
  return {
    gift_card_account: ({ walletId }, { world }) => walletOf(world, walletId).account,
    gift_card_accounts: ({ walletId }, { world }) => walletOf(world, walletId).accounts,
    gift_card_signup: ({ walletId, info, termsAccepted }, { world }) => {
      if (!termsAccepted) throw fail("Accept the PiggyCards terms and conditions first.");
      return (walletOf(world, walletId).account = { kind: "codeSent", email: info.email });
    },
    gift_card_open_terms: () => null,
    gift_card_verify_email: ({ walletId, code }, { world }) => {
      const wallet = walletOf(world, walletId);
      if (wallet.account.kind !== "codeSent" || code !== "123456") throw fail("Check the email code.");
      return activate(wallet, wallet.account.email);
    },
    gift_card_sign_in: ({ walletId, account }, { world }) => {
      const wallet = walletOf(world, walletId);
      const chosen = account === null ? wallet.accounts.find((a) => a.active) : wallet.accounts.find((a) => a.id === account);
      if (!chosen) throw fail("Set up a PiggyCards account first.");
      return activate(wallet, chosen.email);
    },
    gift_card_sign_out: ({ walletId }, { world }) => {
      const wallet = walletOf(world, walletId);
      const active = wallet.accounts.find((a) => a.active);
      return (wallet.account = active ? { kind: "canSignIn", email: active.email, autoResume: false } : { kind: "signedOut" });
    },
    gift_card_brands: ({ walletId }, { world }) => {
      signedIn(world, walletId);
      return BRANDS;
    },
    gift_card_catalog: ({ walletId }, { world }) => {
      signedIn(world, walletId);
      return [{ brandId: IN_STOCK.id, discountBps: 350, hasFixed: true, hasRange: false, minCents: 2500, maxCents: 10000 }];
    },
    gift_card_logo: ({ walletId, brand }, { world }) => {
      signedIn(world, walletId);
      return brand === IN_STOCK.id ? LOGOS.hudson : null;
    },
    gift_card_products: ({ walletId, brand }, { world }) => {
      signedIn(world, walletId);
      return brand === IN_STOCK.id
        ? [{ id: 21, name: IN_STOCK.name, values: VALUES, min: null, max: null, discountBps: 350, instantDelivery: true }]
        : [];
    },
    gift_card_orders: ({ walletId }, { world }) =>
      signedIn(world, walletId).orders.filter((order) => order.walletId === walletId).map((order) => ({ ...order })).reverse(),
    gift_card_create_order: ({ walletId, brand, productId, cents }, { world }) => {
      const state = signedIn(world, walletId);
      if (brand !== IN_STOCK.id || productId !== 21 || !VALUES.includes(cents)) throw fail("This gift card value is unavailable.");
      checkAffordable(world, walletId, 12_345_678);
      const expiresAt = Math.floor(Date.now() / 1000) + 120;
      const order = {
        id: `fixture-order-${state.nextOrderId++}`, name: IN_STOCK.name, cents, expiresAt, txid: null,
        paymentUnknown: false,
        invoice: { address: ADDRESS, duffs: 12_345_678 }, walletId, paid: false,
      };
      state.orders.push(order);
      return order;
    },
    gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const state = giftCards(world);
      const idx = state.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This gift card order is unavailable for this wallet.");
      if (state.orders[idx].txid && !state.orders[idx].paid) throw fail(PAID_DELETE);
      state.orders.splice(idx, 1);
      for (const [handle, id] of state.drafts) {
        if (id === orderId) state.drafts.delete(handle);
      }
      return null;
    },
    gift_card_details: ({ walletId, orderId }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order) throw fail("Gift card order unavailable.");
      return {
        order,
        invoiceVerifiable: !order.paid && order.invoice !== null && !world.giftCardQuoteUnconfirmed,
        status: order.paid ? "complete" : "awaitingPayment",
        cards: order.paid ? [order.cents === 5000
          ? { name: order.name, code: null, pin: null, claimHost: "link-only.fixture.invalid", barcode: null, extras: [] }
          : { name: order.name, code: "FIXTURE-GIFT-CODE", pin: "0000", claimHost: null, barcode: { format: "code128", content: "FIXTURE-GIFT-CODE" }, extras: [] }] : [],
      };
    },
    gift_card_resend: ({ walletId, orderId }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order?.txid || order.paid) throw fail("This order cannot be resent.");
      order.paid = true;
      return null;
    },
    gift_card_open_claim: ({ walletId, orderId, card, host }, { world }) => {
      const order = signedIn(world, walletId).orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order?.paid || order.cents !== 5000 || card !== 0 || host !== "link-only.fixture.invalid") throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    gift_card_draft: ({ walletId, orderId }, ctx) => {
      const state = signedIn(ctx.world, walletId);
      const order = state.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid || Date.now() >= order.expiresAt * 1000) throw fail("The gift card invoice is unavailable.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      state.drafts.set(handle, orderId);
      return handle;
    },
    draft_broadcast: (args, ctx) => {
      if (
        states.get(ctx.world)?.drafts.has(args.draft)
        || ctxStates.get(ctx.world)?.drafts.has(args.draft)
        || cardsrelayStates.get(ctx.world)?.drafts.has(args.draft)
        || bitrefillStates.get(ctx.world)?.drafts.has(args.draft)
      ) {
        throw fail("This draft belongs to a different payment flow.");
      }
      return send.draft_broadcast!(args, ctx);
    },
    draft_create_unsigned: (args, ctx) => {
      if (
        states.get(ctx.world)?.drafts.has(args.draft)
        || ctxStates.get(ctx.world)?.drafts.has(args.draft)
        || cardsrelayStates.get(ctx.world)?.drafts.has(args.draft)
        || bitrefillStates.get(ctx.world)?.drafts.has(args.draft)
      ) {
        throw fail("This draft belongs to a different payment flow.");
      }
      return send.draft_create_unsigned!(args, ctx);
    },
    gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const state = signedIn(world, tx?.walletId ?? "");
      const order = state.orders.find((o) => o.id === orderId && o.walletId === tx?.walletId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || state.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs ||
        recipients[0].isMine || tx.summary.outputs.some((o) => o.isChange && !o.isMine)) throw fail("The payment differs from the gift card invoice.");
      if (order.txid && order.txid !== tx.summary.txid) throw fail("A payment already started for this order.");
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
    // --- CTX fixture handlers ---
    ctx_gift_card_login: ({ email }, { world }) => {
      const s = ctxState(world);
      s.pendingEmail = email;
      return null;
    },
    ctx_gift_card_verify: ({ email, code }, { world }) => {
      const s = ctxState(world);
      if (s.pendingEmail !== email || code !== "123456") throw fail("Check the email code.");
      s.pendingEmail = null;
      s.account = { kind: "signedIn", email };
      return s.account;
    },
    ctx_gift_card_account: (_args, { world }) => ctxState(world).account,
    ctx_gift_card_sign_in: (_args, { world }) => {
      const s = ctxState(world);
      if (s.account.kind === "canSignIn") s.account = { kind: "signedIn", email: s.account.email };
      else if (s.account.kind !== "signedIn") throw fail("Sign in to CTX first.");
      return s.account;
    },
    ctx_gift_card_sign_out: (_args, { world }) => {
      const s = ctxState(world);
      s.account = { kind: "signedOut" };
      return s.account;
    },
    ctx_gift_card_merchants: (_args, { world }) => {
      ctxState(world);
      return CTX_MERCHANTS;
    },
    ctx_gift_card_logo: ({ merchantId }, { world }) => {
      ctxState(world);
      const m = CTX_MERCHANTS.find((x) => x.id === merchantId);
      return m?.hasLogo ? (m.id === "ctx-1" ? LOGOS.hudson : LOGOS.coffee) : null;
    },
    ctx_gift_card_merchant: ({ merchantId }, { world }) => {
      ctxSignedIn(world);
      const m = CTX_MERCHANTS.find((m) => m.id === merchantId);
      if (!m) throw fail("CTX merchant unavailable.");
      return m;
    },
    ctx_gift_card_open_claim: ({ orderId, host }, { world }) => {
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      if (!order?.paid || !order.redeemHost || order.redeemHost !== host) throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    ctx_gift_card_purchase: ({ walletId, merchantId, cents }, { world }) => {
      const s = ctxSignedIn(world);
      const m = CTX_MERCHANTS.find((m) => m.id === merchantId);
      const valid =
        m !== undefined &&
        (m.values.includes(cents) || (m.min !== null && m.max !== null && cents >= m.min && cents <= m.max));
      if (!m || !valid) throw fail("This gift card value is unavailable.");
      const createdAt = Math.floor(Date.now() / 1000);
      const order: CtxOrder & { walletId: string; paid: boolean; redeemHost: string | null } = {
        id: `ctx-order-${s.nextOrderId++}`,
        merchantName: m.name,
        cents,
        status: "unpaid",
        invoice: { address: ADDRESS, duffs: 12_345_678 },
        txid: null,
        paymentUnknown: false,
        createdAt,
        expiresAt: createdAt + 120,
        walletId,
        paid: false,
        redeemHost: cents === 5000 ? "ctx-link.fixture.invalid" : null,
      };
      s.orders.push(order);
      return order;
    },
    ctx_gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const s = ctxState(world);
      const idx = s.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This CTX order is unavailable.");
      if (s.orders[idx].txid && !s.orders[idx].paid) throw fail(PAID_DELETE);
      s.orders.splice(idx, 1);
      for (const [handle, id] of s.drafts) {
        if (id === orderId) s.drafts.delete(handle);
      }
      return null;
    },
    ctx_gift_card_details: ({ orderId }, { world }) => {
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      if (!order) throw fail("CTX order unavailable.");
      return {
        order,
        invoiceVerifiable: order.status === "unpaid" && order.invoice !== null && !world.giftCardQuoteUnconfirmed && !world.ctxInvoiceProblem,
        finished: order.status === "fulfilled" || order.status === "rejected",
        cardNumber: order.paid ? "FIXTURE-CTX-CODE" : null,
        cardPin: order.paid ? "1234" : null,
        redeemUrl: order.paid && order.redeemHost ? `https://${order.redeemHost}/claim` : null,
        barcode: order.paid ? { format: "qr", content: "FIXTURE-CTX-CODE" } : null,
        extras: [],
        invoiceProblem: order.status === "unpaid" && !order.paid ? world.ctxInvoiceProblem ?? null : null,
      };
    },
    ctx_gift_card_orders: ({ walletId }, { world }) =>
      ctxSignedIn(world).orders.filter((order) => order.walletId === walletId).map((order) => ({ ...order })).reverse(),
    ctx_gift_card_draft: ({ walletId, orderId }, ctx) => {
      const s = ctxSignedIn(ctx.world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid) throw fail("The CTX invoice is unavailable.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      s.drafts.set(handle, orderId);
      return handle;
    },
    ctx_gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const s = ctxSignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || s.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs) throw fail("The payment differs from the CTX invoice.");
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        order.status = "paid";
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
    // --- CardsRelay fixture handlers ---
    cardsrelay_gift_card_login: ({ email }, { world }) => {
      cardsrelayState(world).pendingEmail = email;
      return null;
    },
    cardsrelay_gift_card_verify: ({ email, code }, { world }) => {
      const s = cardsrelayState(world);
      if (s.pendingEmail !== email || code !== "123456") throw fail("That code is not right. 4 tries left.");
      s.pendingEmail = null;
      s.account = { kind: "signedIn", email };
      return s.account;
    },
    cardsrelay_gift_card_account: (_args, { world }) => cardsrelayState(world).account,
    cardsrelay_gift_card_sign_in: (_args, { world }) => {
      const s = cardsrelayState(world);
      if (s.account.kind === "canSignIn") s.account = { kind: "signedIn", email: s.account.email };
      else if (s.account.kind !== "signedIn") throw fail("Sign in to CardsRelay first.");
      return s.account;
    },
    cardsrelay_gift_card_sign_out: (_args, { world }) => {
      const s = cardsrelayState(world);
      s.account = { kind: "signedOut" };
      return s.account;
    },
    cardsrelay_gift_card_merchants: (_args, { world }) => {
      cardsrelayState(world);
      return CARDSRELAY_MERCHANTS.map((m) => ({ ...m, values: [], min: null, max: null }));
    },
    cardsrelay_gift_card_logo: ({ merchantId }, { world }) => {
      cardsrelayState(world);
      return CARDSRELAY_MERCHANTS.find((m) => m.id === merchantId)?.hasLogo ? LOGOS.hudson : null;
    },
    cardsrelay_gift_card_merchant: ({ merchantId }, { world }) => {
      cardsrelayState(world);
      const m = CARDSRELAY_MERCHANTS.find((m) => m.id === merchantId);
      if (!m) throw fail("This CardsRelay merchant is currently unavailable.");
      return { ...m, hasLogo: false, delayed: false };
    },
    cardsrelay_gift_card_open_claim: ({ orderId, card, host }, { world }) => {
      const order = cardsrelaySignedIn(world).orders.find((o) => o.id === orderId);
      if (!order?.paid || cardsrelayCards(order)[card]?.redeemHost !== host) throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    cardsrelay_gift_card_purchase: ({ walletId, merchantId, merchantName, cents }, { world }) => {
      const s = cardsrelaySignedIn(world);
      const m = CARDSRELAY_MERCHANTS.find((m) => m.id === merchantId);
      if (!m || !(m.values.includes(cents) || (m.min !== null && m.max !== null && cents >= m.min && cents <= m.max))) {
        throw fail("This merchant doesn't sell that amount. Choose another amount.");
      }
      const createdAt = Math.floor(Date.now() / 1000);
      const mainnet = world.launch.network.kind === "mainnet";
      const order: CardsRelayOrder & { walletId: string; paid: boolean } = {
        id: `cr-order-${s.nextOrderId++}`,
        merchantId,
        merchantName,
        cents,
        paymentCents: Math.round((cents * (10_000 - m.discountBps)) / 10_000),
        discountBps: m.discountBps,
        status: "unpaid",
        reason: null,
        invoice: { address: mainnet ? ADDRESS : "yXdjeVZqmWp4ZcVJ2Hh8hcFhUzFE8wD1Cd", duffs: 12_345_678 },
        txid: null,
        paymentUnknown: false,
        refundAddress: mainnet ? "XpESxaUmonkq8RaLLp46Brx2K39ggQe226" : "yMsgnH1xKGa85n4bq2imrZbG2KgrmGttAV",
        createdAt,
        expiresAt: createdAt + 1740,
        walletId,
        paid: false,
      };
      s.orders.push(order);
      return order;
    },
    cardsrelay_gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const s = cardsrelayState(world);
      const idx = s.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This CardsRelay order is unavailable.");
      if (s.orders[idx].txid && !s.orders[idx].paid) throw fail(PAID_DELETE);
      s.orders.splice(idx, 1);
      for (const [handle, id] of s.drafts) {
        if (id === orderId) s.drafts.delete(handle);
      }
      return null;
    },
    cardsrelay_gift_card_details: ({ orderId }, { world }) => {
      const order = cardsrelaySignedIn(world).orders.find((o) => o.id === orderId);
      if (!order) throw fail("This CardsRelay order is unavailable.");
      if (world.cardsrelayRefund && !order.paid) {
        Object.assign(order, { status: "rejected", reason: "refunded", invoice: null, expiresAt: 0 });
      }
      return {
        order: { ...order },
        invoiceVerifiable: order.status === "unpaid" && order.invoice !== null && !world.giftCardQuoteUnconfirmed,
        finished: order.status === "fulfilled" || order.reason === "refunded",
        cards: order.paid ? cardsrelayCards(order) : [],
        refund: order.reason === "refunded" ? (world.cardsrelayRefund ?? null) : null,
        partialRefund: null,
      };
    },
    cardsrelay_gift_card_orders: ({ walletId }, { world }) =>
      cardsrelaySignedIn(world).orders.filter((o) => o.walletId === walletId).map((o) => ({ ...o })).reverse(),
    cardsrelay_gift_card_draft: ({ walletId, orderId }, ctx) => {
      const s = cardsrelaySignedIn(ctx.world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid) throw fail("The CardsRelay invoice is unavailable or has expired.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      s.drafts.set(handle, orderId);
      return handle;
    },
    cardsrelay_gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const s = cardsrelaySignedIn(world);
      const order = s.orders.find((o) => o.id === orderId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || s.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs) throw fail("The payment differs from the gift card invoice.");
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        order.status = "fulfilled";
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
    // --- Bitrefill fixture handlers ---
    bitrefill_gift_card_account: ({ walletId }, { world }) => bitrefillAccount(bitrefillState(world), walletId),
    bitrefill_gift_card_resume: ({ walletId }, { world }) => {
      const s = bitrefillState(world);
      const cur = bitrefillAccount(s, walletId);
      const next: BitrefillAccount = cur.kind === "canSignIn" ? { kind: "signedIn", guestEmail: cur.guestEmail } : cur;
      s.accounts.set(walletId, next);
      return next;
    },
    bitrefill_gift_card_sign_in: ({ walletId }, { world }) => {
      const s = bitrefillState(world);
      const cur = bitrefillAccount(s, walletId);
      const next: BitrefillAccount = { kind: "signedIn", guestEmail: cur.guestEmail };
      s.accounts.set(walletId, next);
      return next;
    },
    bitrefill_gift_card_cancel_sign_in: () => null,
    bitrefill_gift_card_sign_out: ({ walletId }, { world }) => {
      const s = bitrefillState(world);
      const cur = bitrefillAccount(s, walletId);
      const next: BitrefillAccount = { kind: "guest", guestEmail: cur.guestEmail };
      s.accounts.set(walletId, next);
      return next;
    },
    bitrefill_gift_card_merchants: ({ country }, { world }) => {
      bitrefillState(world);
      return BITREFILL_CATALOG[country.toUpperCase()] ?? [];
    },
    bitrefill_gift_card_logo: ({ merchantId }, { world }) => {
      bitrefillState(world);
      return merchantId === "fixture-groceries-usa" ? LOGOS.hudson : merchantId === "steam-usa" ? LOGOS.arcade : null;
    },
    bitrefill_gift_card_merchant: ({ merchantId }, { world }) => {
      bitrefillState(world);
      const d = BITREFILL_DETAILS[merchantId];
      if (!d) throw fail("Bitrefill merchant unavailable.");
      return d;
    },
    bitrefill_gift_card_purchase: ({ walletId, purchase }, { world }) => {
      const s = bitrefillState(world);
      const d = BITREFILL_DETAILS[purchase.merchantId];
      if (!d) throw fail("Bitrefill merchant unavailable.");
      const acc = bitrefillAccount(s, walletId);
      if (purchase.guest) {
        const em = purchase.email?.trim() ?? "";
        if (!em.includes("@")) throw fail("Enter a valid email address for your receipt.");
        s.accounts.set(walletId, { ...acc, guestEmail: em });
      } else if (acc.kind !== "signedIn") {
        throw fail("Sign in with Bitrefill or check out as guest with a receipt email.");
      }
      const createdAt = Math.floor(Date.now() / 1000);
      const order: BitrefillOrder & { walletId: string; paid: boolean; instructions: string | null; claimHost: string | null } = {
        id: `br-order-${s.nextOrderId++}`,
        merchantId: d.id,
        merchantName: purchase.merchantName,
        currency: purchase.currency,
        faceMinor: purchase.faceMinor,
        paymentMinor: purchase.paymentMinor,
        status: "unpaid",
        invoice: { address: ADDRESS, duffs: 12_345_678 },
        txid: null,
        paymentUnknown: false,
        createdAt,
        expiresAt: createdAt + 900,
        walletId,
        paid: false,
        instructions: d.instructions,
        claimHost: null,
      };
      s.orders.push(order);
      return order;
    },
    bitrefill_gift_card_orders: ({ walletId }, { world }) =>
      bitrefillState(world).orders.filter((order) => order.walletId === walletId).map((order) => ({ ...order })).reverse(),
    bitrefill_gift_card_details: ({ walletId, orderId }, { world }) => {
      const s = bitrefillState(world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order) throw fail("Bitrefill order unavailable.");
      return {
        order,
        invoiceVerifiable: order.status === "unpaid" && order.invoice !== null && !world.giftCardQuoteUnconfirmed,
        finished: order.status === "complete" || order.status === "failed",
        cards: order.paid
          ? [{
              code: "FIXTURE-BITREFILL-CODE",
              pin: "4321",
              claimHost: order.claimHost,
              instructions: order.instructions,
              barcode: world.bitrefillNoBarcode ? null : { format: "qr", content: "FIXTURE-BITREFILL-CODE" },
              expires: null,
              extras: [],
            }]
          : [],
      };
    },
    bitrefill_gift_card_delete_order: ({ walletId, orderId }, { world }) => {
      const s = bitrefillState(world);
      const idx = s.orders.findIndex((o) => o.id === orderId && o.walletId === walletId);
      if (idx === -1) throw fail("This Bitrefill order is unavailable.");
      if (s.orders[idx].txid && !s.orders[idx].paid) throw fail(PAID_DELETE);
      s.orders.splice(idx, 1);
      for (const [handle, id] of s.drafts) {
        if (id === orderId) s.drafts.delete(handle);
      }
      return null;
    },
    bitrefill_gift_card_open_claim: ({ walletId, orderId, host }, { world }) => {
      const s = bitrefillState(world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order?.paid || order.claimHost !== host) throw fail("The redemption link is unavailable.");
      world.giftClaimOpened = host;
      return null;
    },
    bitrefill_gift_card_draft: ({ walletId, orderId }, ctx) => {
      const s = bitrefillState(ctx.world);
      const order = s.orders.find((o) => o.id === orderId && o.walletId === walletId);
      if (!order || !order.invoice || order.txid) throw fail("The Bitrefill invoice is unavailable.");
      const handle = send.new_tx_draft!({ walletId }, ctx);
      s.drafts.set(handle, orderId);
      return handle;
    },
    bitrefill_gift_card_broadcast: ({ orderId, draft, prepared }, ctx) => {
      const { world } = ctx;
      const tx = world.send.prepared[prepared];
      const s = bitrefillState(world);
      const order = s.orders.find((o) => o.id === orderId);
      const invoice = order?.invoice;
      const recipients = tx?.summary.outputs.filter((o) => !o.isChange);
      if (!order || !invoice || !tx || s.drafts.get(draft) !== orderId || tx.draft !== draft || recipients?.length !== 1 ||
        recipients[0].address !== invoice.address || recipients[0].amount !== invoice.duffs) {
        throw fail("The payment differs from the Bitrefill invoice.");
      }
      order.txid = tx.summary.txid;
      try {
        const result = send.draft_broadcast!({ draft, prepared }, ctx);
        order.paid = true;
        order.status = "complete";
        return result;
      } catch (e) {
        if (!tx.handedOver) order.txid = null;
        throw e;
      }
    },
  };
}

function bitrefillAccount(state: BitrefillState, walletId: string): BitrefillAccount {
  let account = state.accounts.get(walletId);
  if (!account) {
    account = { kind: "guest", guestEmail: null };
    state.accounts.set(walletId, account);
  }
  return account;
}

function bitrefillState(world: World): BitrefillState {
  if (world.launch.network.kind !== "mainnet" || !world.settings.ui.bitrefillGiftCardsNetworks.includes("mainnet")) {
    throw fail("Enable experimental Bitrefill gift cards on mainnet first.");
  }
  let state = bitrefillStates.get(world);
  if (!state) {
    state = { accounts: new Map(), orders: [], drafts: new Map(), nextOrderId: 1 };
    bitrefillStates.set(world, state);
  }
  return state;
}

function cardsrelayCards(order: CardsRelayOrder): CardsRelayCard[] {
  const card: CardsRelayCard = { number: "TEST-6A3A-36D8-F87E", pin: "4821", redeemHost: null, redeemChallenge: null, barcodeValue: null, barcodeFormat: null };
  if (order.merchantId === "cr-barcode-fixed") return [{ ...card, barcodeValue: "4006381333931", barcodeFormat: "ean13" }];
  if (order.merchantId === "cr-groceries-range") return [{ ...card, pin: null, redeemHost: "redeem.fixture.invalid", redeemChallenge: "9034" }];
  return [card];
}

function cardsrelayState(world: World): CardsRelayState {
  if (!world.settings.ui.cardsrelayGiftCardsNetworks.includes(world.launch.network.dirName)) {
    throw fail("Turn on CardsRelay gift cards in Settings first.");
  }
  let state = cardsrelayStates.get(world);
  if (!state) {
    state = { account: { kind: "signedOut" }, pendingEmail: null, orders: [], drafts: new Map(), nextOrderId: 1 };
    cardsrelayStates.set(world, state);
  }
  return state;
}

function cardsrelaySignedIn(world: World): CardsRelayState {
  const s = cardsrelayState(world);
  if (s.account.kind !== "signedIn") throw fail("Sign in to CardsRelay first.");
  return s;
}

function ctxState(world: World): CtxState {
  if (!world.settings.ui.ctxGiftCardsNetworks.includes(world.launch.network.dirName)) {
    throw fail("Enable experimental CTX gift cards in Settings first.");
  }
  let state = ctxStates.get(world);
  if (!state) {
    const saved = (world.ctxGiftCards ??= { account: { kind: "signedOut" }, pendingEmail: null, orders: [], nextOrderId: 1 });
    // Open drafts live in memory only, as in the app: not enumerable, so a relaunch drops them.
    state = Object.defineProperty(saved, "drafts", { value: new Map<number, string>(), enumerable: false }) as CtxState;
    ctxStates.set(world, state);
  }
  return state;
}

function ctxSignedIn(world: World): CtxState {
  const s = ctxState(world);
  if (s.account.kind !== "signedIn") throw fail("Sign in to CTX first.");
  return s;
}
