import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { errorMessage } from "../../api/backend";
import type { ContactDetailInfo, ContactRecipient, NetworkInfo } from "../../api/generated/types";
import { keys, useBackend, useBalance, useDexAssets, useLockStatus, usePaymentPending, usePlatformActivity, usePlainSpendable, usePoolBalances, useShieldedStatus, useWallets } from "../../api/queries";
import { heldForRescan } from "../../app/rescanHold";
import { RescanHoldAction } from "../RescanHoldAction";
import { navigate, ui, useUi, type PayPrefill } from "../../app/ui";
import { useCoinJoinStatus } from "../../coinjoin/queries";
import { corePools } from "../../format/homeBalance";
import { Chip, DashButton } from "../../components/basics";
import { EVM_CHOICES, type ExternalCryptoMatch } from "../../dex/address";
import { resolveCatalogAsset } from "../../dex/link";
import { refreshAfter, useContactDetail, useContactsOwner, useHasKeys } from "../../contacts/queries";
import { shortId } from "../../contacts/model";
import { fieldAmount, useDisplay } from "../../format/display";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { sendFor } from "../../platform/send";
import { shieldedCanChange } from "../../shielded/flow";
import { SHIELDED_SPENDS_COPY, shieldedSpendsOff } from "../../shielded/spends";
import { ShieldedSheet } from "../ShieldedSheet";
import { AddressBookPicker } from "../tools/AddressBook";
import { Outcome as ActionLine } from "../tools/common";
import { QuestionSheet, Sheet } from "../../components/sheet";
import { middleTruncate } from "../../components/detail";
import { ActionOnPhone, FoldOnPhone } from "../../components/adaptive";
import { InsetGroup } from "../../components/InsetGroup";
import { useCompact } from "../../app/layout";
import { CoinControl } from "./CoinControl";
import { ConfirmSheet } from "./ConfirmSheet";
import { ExternalAmountFields, useExternalPayAmount } from "./ExternalAmountFields";
import { FoundUser } from "./FoundUser";
import { MoreRecipient, type MoreRow } from "./MoreRecipients";
import { PayBanner } from "./PayBanner";
import { BalanceAmount, BalancePaySheet, FromStep, useBalancePay } from "./PayFromBalance";
import { HeldPlatformSend, PayFromPlatform, platformSendMayLand } from "./PayFromPlatform";
import { ShieldedMemo, useShieldedPay } from "./PayFromShielded";
import { RecipientField } from "./RecipientField";
import { ResultSheet, SendingSheet } from "./ResultSheet";
import { UnsignedPsbt } from "./UnsignedPsbt";
import { acceptsToo, blocks, payBanner, payeeOf, resolveText, type Banner, type Payee } from "./contact";
import { useResolveLock } from "./contactQueries";
import { AmountFields, draftSpec, FormField, PayFooter, payFormKey, useAvailable, useAvailableRead, useEstimate, useMax, usePayAmount, usePaySheets } from "./form";
import { defaultSource, type SourceChoice } from "./defaultSource";
import { chosenReason, coreRowDuffs, fromRows, liveSources, plainOffer, sourceLabel, type PaySource } from "./fromBalance";
import { pendingShortfall } from "../../format/spendable";
import { addressProblem, confirmedOf, DEFAULT_ADVANCED, isContact, multiRecipientPay, recipientOf, reviewBlockedReason, type Advanced } from "./model";
import { editRecipient, type RecipientEntry, type FoundHit } from "./recipient";
import { PayScanModel, type Scanned } from "./scan";
import { useDraft } from "./useDraft";
import { RouteConfirmSheet } from "./SendRoute";
import { RouteLines, RouteSheet } from "../RoutePending";
import { paymentTotal, routeErrorText, type PaymentQuote } from "./sendRouteFlow";
import { pairRoute } from "./sendMatrix";
import { transferFor } from "../../transfer/model";
import { TransferSheet } from "../TransferSheet";
import { useSendRouteQuote } from "../../api/queries";
import { NotKept } from "../../app/KeptPage";
import { SelectMenu } from "../../components/SelectMenu";

type PickedPayee = { payee: Payee };

export function Pay({
  prefill, coins, walletId, network,
}: {
  prefill: PayPrefill | null;
  coins: string[] | null;
  walletId: string;
  network: NetworkInfo;
}) {
  const t = useT();
  const b = useBackend();
  const client = useQueryClient();
  const shown = useDisplay(network);
  const instance = useId();
  const lockState = useLockStatus().data?.state;
  const locked = lockState === "locked";
  const draft = useDraft(walletId, locked);
  const watchOnly = useWallets().data?.find((w) => w.walletId === walletId)?.watchOnly;
  const { owner, retry: retryOwner } = useContactsOwner(walletId);
  const selection = useUi((s) => s.payContact?.walletId === walletId ? s.payContact : null);
  const contact = selection?.contact ?? null;
  const identity = selection?.identity ?? null;
  const [shownAs, setShownAs] = useState<PickedPayee | null>(null);
  const [found, setFound] = useState<FoundHit | null>(null);
  const [external, setExternal] = useState<ExternalCryptoMatch | null>(null);
  const [externalAssetId, setExternalAssetId] = useState<string>("");
  const lastSearch = useRef("");
  const [entry, setEntry] = useState<RecipientEntry>(() => ({ text: prefill?.address ?? "", address: null, revision: 0 }));
  const entryNow = useRef(entry);
  const updateEntry = (next: RecipientEntry) => {
    entryNow.current = next;
    setEntry(next);
  };

  const [validation, setValidation] = useState<{ text: string; problem: string } | null>(null);
  const validate = useCallback((text: string, problem: string | null) => {
    setValidation(problem === null ? null : { text, problem });
  }, []);
  const inputProblem = validation?.text === entry.text ? validation.problem : null;

  const rawAmount = usePayAmount(shown, prefill?.amount ? fieldAmount(shown, prefill.amount) : "");
  const amountOrigin = useRef<"none" | "user" | "link" | "coreMax">(prefill?.amount ? "link" : "none");
  const setAmountFrom = useCallback((origin: "none" | "user" | "link" | "coreMax", text: string) => {
    amountOrigin.current = text.trim() === "" ? "none" : origin;
    rawAmount.setText(text);
  }, [rawAmount.setText]);
  const amount: ReturnType<typeof usePayAmount> = {
    ...rawAmount,
    setText: (next) => {
      if (typeof next === "string") return setAmountFrom("user", next);
      rawAmount.setText((prev) => {
        const value = next(prev);
        amountOrigin.current = value.trim() === "" ? "none" : "user";
        return value;
      });
    },
    fiat: {
      ...rawAmount.fiat,
      onChange: (text: string) => {
        amountOrigin.current = text.trim() === "" ? "none" : "user";
        rawAmount.fiat.onChange(text);
      },
    },
  };
  const [label, setLabel] = useState(prefill?.label ?? "");
  const labelOrigin = useRef<"none" | "user" | "link">(prefill?.label ? "link" : "none");
  const setLabelFrom = (origin: "none" | "user" | "link", value: string) => {
    labelOrigin.current = value === "" ? "none" : origin;
    setLabel(value);
    // A label or message a link or a scan filled is shown, even after the note was folded away.
    if (origin === "link" && value !== "") setNoteOpen(null);
  };
  const [message, setMessage] = useState(prefill?.message ?? "");
  const messageOrigin = useRef<"none" | "user" | "link">(prefill?.message ? "link" : "none");
  const setMessageFrom = (origin: "none" | "user" | "link", value: string) => {
    messageOrigin.current = value === "" ? "none" : origin;
    setMessage(value);
    if (origin === "link" && value !== "") setNoteOpen(null);
  };
  const [linkUsername, setLinkUsername] = useState(prefill?.username ?? null);
  const [note, setNote] = useState("");
  const [memo, setMemo] = useState(prefill?.memo ?? "");
  // The source the user picked, and the one the form started on (defaultSource.ts), each for one
  // recipient: the address form, or one contact.
  const [explicitSource, setExplicitSource] = useState<{ key: string; source: "core" | "shielded" | "platform" } | null>(null);
  const [startedOn, setStartedOn] = useState<{ key: string; choice: SourceChoice } | null>(null);
  const resetSource = () => {
    setExplicitSource(null);
    setStartedOn(null);
  };
  // "Add note" and "Advanced" fold open under their buttons. Until the user opens or closes one it
  // follows what it holds: a note, hand-picked coins, or a watch-only wallet's unsigned transaction.
  const [noteOpen, setNoteOpen] = useState<boolean | null>(null);
  const [optionsOpen, setOptionsOpen] = useState<boolean | null>(null);
  // A phone's note or Advanced, each in its own sheet over Options.
  const [phoneSheet, setPhoneSheet] = useState<"note" | "advanced" | null>(null);
  // A phone's Note sheet shows the address-book label too when one is set (a link's or a scan's), so it can be
  // seen and cleared; it stays while the sheet is open.
  const [phoneLabel, setPhoneLabel] = useState(false);
  const compact = useCompact();
  const subtractFeeByDefault = () => ui.get().prefs.subtractFeeByDefault;
  const [subtractFee, setSubtractFeeFirst] = useState(subtractFeeByDefault);
  const [advanced, setAdvanced] = useState<Advanced>(coins?.length ? { ...DEFAULT_ADVANCED, coins: "selected", selected: coins } : DEFAULT_ADVANCED);
  const [more, setMore] = useState<MoreRow[]>([]);
  const multi = contact === null && found === null && multiRecipientPay(network);
  const nextRow = useRef(1);
  const noteShown = noteOpen ?? (contact ? note !== "" : label !== "" || message !== "");
  const optionsShown = optionsOpen ?? (advanced.coins === "selected" || (contact === null && watchOnly === true));
  const setSubtractFee = useCallback((on: boolean) => {
    setSubtractFeeFirst(on);
    if (on) setMore((rows) => rows.map((r) => (r.subtractFee ? { ...r, subtractFee: false } : r)));
  }, []);
  const [picking, setPicking] = useState(false);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const recipientField = useRef<HTMLInputElement>(null);
  const amountField = useRef<HTMLInputElement>(null);
  const restoreAmountFocus = useRef(false);
  const bindAmountField = useCallback((input: HTMLInputElement | null) => {
    if (input === null) restoreAmountFocus.current = document.activeElement === amountField.current;
    else {
      if (restoreAmountFocus.current && document.activeElement === document.body) input.focus({ preventScroll: true });
      restoreAmountFocus.current = false;
    }
    amountField.current = input;
  }, []);
  const retryButton = useRef<HTMLButtonElement>(null);
  const psbtButton = useRef<HTMLButtonElement>(null);
  const psbtSummary = useRef<HTMLElement>(null);
  const openedBy = useRef<"review" | "psbt">("review");

  const [acceptedContact, setAcceptedContact] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [lostFound, setLostFound] = useState<{ text: string; resolved: boolean } | null>(null);
  const [reopen, setReopen] = useState<{ spec: string; at: number } | null>(null);
  const resolve = useResolveLock(walletId, identity, contact);
  const resetRecipient = (text: string) => {
    updateEntry(editRecipient(entryNow.current, text));
    setLinkUsername(null);
    if (amountOrigin.current === "link") setAmountFrom("none", "");
    if (labelOrigin.current === "link") setLabelFrom("none", "");
    if (messageOrigin.current === "link") setMessageFrom("none", "");
    setFound(null);
    setExternal(null);
    setExternalAssetId("");
    setShownAs(null);
    setAcceptedContact(null);
    setChecked(null);
    setLostFound(null);
    setReopen(null);
    setMemo("");
  };
  const changeRecipient = (text: string) => {
    resetRecipient(text);
    if (contact !== null) {
      setNote("");
      resetSource();
      setAdvanced(DEFAULT_ADVANCED);
      setSubtractFee(subtractFeeByDefault());
    }
    ui.set({ payContact: null, payPrefill: null });
  };
  const clearAddress = () => {
    changeRecipient("");
    setLabelFrom("none", "");
    setMessageFrom("none", "");
  };
  const clearAddressForm = () => {
    resetRecipient("");
    setLabelFrom("none", "");
    setMessageFrom("none", "");
    setMore([]);
    ui.set({ payPrefill: null });
  };
  const clearAll = () => {
    clearAddressForm();
    setAmountFrom("none", "");
    setSubtractFee(subtractFeeByDefault());
    setAdvanced(DEFAULT_ADVANCED);
    resetSource();
    focusRecipient();
  };
  const focusRecipient = () => requestAnimationFrame(() => recipientField.current?.focus());
  const chooseSaved = (address: string, name: string) => {
    changeRecipient(address);
    if (labelOrigin.current === "none" && name) setLabelFrom("link", name);
    focusRecipient();
  };
  const pickContact = (picked: PickedPayee) => {
    if (owner.kind !== "identity") return;
    clearAddress();
    setMore([]);
    setAdvanced(DEFAULT_ADVANCED);
    setSubtractFee(subtractFeeByDefault());
    setShownAs(picked);
    ui.set({ payContact: { walletId, identity: owner.identity, contact: picked.payee.contact }, payCoins: null });
    requestAnimationFrame(() => amountField.current?.focus());
  };
  const pickUser = (hit: FoundHit, input?: string) => {
    if (owner.kind !== "identity") return;
    if (input !== undefined) {
      const current = entryNow.current;
      if (current.address !== null || current.text.trim() !== input || scanner.busy || contact !== null || found !== null) return;
    }
    if (hit.relation === "contact") {
      pickContact({
        payee: payeeOf({ contact: hit.identity, alias: null, displayName: hit.displayName, username: hit.username }),
      });
    } else {
      lastSearch.current = input !== undefined ? "" : entryNow.current.text;
      clearAddress();
      setFound(hit);
    }
  };
  const fillRequest = (s: Scanned) => {
    if (s.amount !== null && (amountOrigin.current === "none" || amountOrigin.current === "link")) setAmountFrom("link", fieldAmount(shown, s.amount));
    if (s.label) setLabelFrom("link", s.label);
    if (s.message) setMessageFrom("link", s.message);
    if (s.memo) setMemo(s.memo);
  };
  const onScanned = useRef<(s: Scanned) => void>(() => undefined);
  onScanned.current = (s) => {
    changeRecipient(s.address);
    fillRequest(s);
    focusRecipient();
  };
  const scanner = useModel(useMemo(() => new PayScanModel(b, network.dirName, (s) => onScanned.current(s)), [b, network.dirName]));
  useEffect(() => () => scanner.dispose(), [scanner]);

  const sheets = usePaySheets(payFormKey(walletId, contact ?? undefined), walletId, draft, () => {
    setAmountFrom("none", "");
    setSubtractFee(subtractFeeByDefault());
    setAdvanced(DEFAULT_ADVANCED);
    resetSource();
    if (contact !== null) setNote("");
    else clearAddressForm();
  }, contact === null ? "link" : null);
  const { phase } = sheets;
  const sentInBackground = phase.kind === "result" && phase.dismissed && phase.outcome.kind === "sent";
  useEffect(() => {
    if (sentInBackground) sheets.done(false);
  }, [sentInBackground, sheets]);
  const backToForm = () => {
    if (openedBy.current === "psbt") return psbtButton.current?.disabled === false ? psbtButton.current : psbtSummary.current;
    return retryButton.current ?? (reviewButton.current?.disabled === false ? reviewButton.current : contact ? amountField.current : recipientField.current);
  };
  const address = entry.address;
  // Picking a balance can end the card sooner (a balance that pays through another has no amount
  // and no Review). The room the card took stays until the recipient changes, so a page scrolled
  // to its end does not scroll back and move the balances under the pointer.
  const pageKeep = useRef<HTMLDivElement>(null);
  const keepHeight = () => {
    const keep = pageKeep.current;
    if (keep) keep.style.minHeight = `${Math.ceil(keep.getBoundingClientRect().height)}px`;
  };
  useLayoutEffect(() => {
    if (pageKeep.current) pageKeep.current.style.minHeight = "";
  }, [entry.revision, contact]);
  const shieldedStatus = useShieldedStatus(walletId).data ?? null;
  const shieldedRoute = shieldedStatus?.active ? shieldedStatus : null;
  const spendsOff = shieldedSpendsOff(shieldedStatus);
  const shieldedTo = address?.route === "shielded" && shieldedRoute !== null;
  const addrError = address?.route === "shielded" && !shieldedTo ? addressProblem({ kind: "shielded" }) : null;
  const platform = address?.route === "platform";

  const detail = useContactDetail(walletId, identity ?? "", contact);
  const hasKeys = useHasKeys(walletId, identity);
  const accepted = acceptedContact !== null && acceptedContact === contact;
  const accepts = acceptsToo(detail.data, accepted);
  const summary = detail.data?.summary;
  const payee = contact === null ? null : summary
    ? { payee: payeeOf(summary) }
    : shownAs?.payee.contact === contact ? shownAs
    : { payee: payeeOf({ contact, alias: null, displayName: null, username: null }) };
  const banner = contact === null ? null : payBanner({
    detail: detail.data,
    readError: detail.data === undefined && detail.isError ? errorMessage(detail.error) : null,
    watchOnly, lock: lockState, hasKeys, accepted,
  });
  const lockHeld = blocks(banner);
  const lockTxid = detail.data?.paymentLock?.txid ?? null;
  const check = () => {
    if (identity === null || contact === null) return;
    setChecked(lockTxid);
    resolve.mutate({ identity, contact });
  };
  const checkedLock = resolve.variables?.contact === contact && resolve.variables?.identity === identity && (lockTxid === null || lockTxid === checked);
  const resolvedLock = !checkedLock ? null
    : resolve.isError ? { text: errorMessage(resolve.error), resolved: false }
    : resolve.data ? resolveText(resolve.data)
    : null;

  const discreet = useUi((s) => s.discreet);
  const availableRead = useAvailableRead(walletId, advanced, sheets.held);
  const available = availableRead.duffs;
  const pools = usePoolBalances(walletId);
  const walletBalance = useBalance(walletId).data;
  const paymentPending = usePaymentPending(walletId);
  const pendingCore = paymentPending.confirming;
  const coinjoinRead = useCoinJoinStatus(walletId);
  const coinjoin = coinjoinRead.data;
  const plainRead = usePlainSpendable(walletId);
  const plainSpendable = plainRead.data;
  const rescanHeld = heldForRescan(plainRead.error);
  const core = walletBalance ? corePools(walletBalance, coinjoin, plainSpendable, paymentPending.spendable) : null;
  const recipientPool = platform ? "platform" : shieldedTo ? "shielded" : undefined;
  const sourceKey = contact ?? "address";
  // Every source can be picked for every kind of address. A pick holds for the kind of address
  // it was made for: a Shielded or Platform address starts on its own balance until another is picked.
  const pickKey = `${sourceKey}|${recipientPool ?? ""}`;
  const explicit = explicitSource?.key === pickKey ? explicitSource.source : null;
  const started = startedOn?.key === pickKey ? startedOn.choice : null;
  const balanceSource = explicit ?? (started && started.source !== "mixed" ? started.source : recipientPool ?? "core");
  const source: PaySource = balanceSource === "core" && advanced.coins === "mixed" ? "mixed" : balanceSource;
  const sourceNow = useRef(source);
  sourceNow.current = source;
  const selectSource = (next: PaySource) => {
    if (sheets.held) return;
    keepHeight();
    setExplicitSource({ key: pickKey, source: next === "mixed" ? "core" : next });
    if (next === "mixed") setAdvanced({ ...advanced, coins: "mixed" });
    if (next === "core" && advanced.coins === "mixed") setAdvanced({ ...advanced, coins: "any" });
  };
  const mixedDuffs = core?.mixed;
  // No mixing session running: a normal payment may spend the CoinJoin denominations too (after the ordinary
  // coins), so the Dash wallet holds what Max sends, the engine's `maxSpendable`, not what Mixed and Mixing leave.
  const corePool = coinjoin?.state === "idle" && coinjoin.sessions.length === 0 && plainSpendable !== undefined ? plainSpendable : core?.core;
  const mixedAvailableRead = useAvailableRead(walletId, { ...DEFAULT_ADVANCED, coins: "mixed" }, sheets.held || typeof mixedDuffs !== "number");
  const mixedAvailable = mixedAvailableRead.duffs;
  const live = liveSources(network.kind);
  const rows = fromRows({
    coreDuffs: coreRowDuffs(advanced.coins === "selected", available, corePool), mixedDuffs: core ? (typeof mixedDuffs === "number" ? mixedDuffs : 0) : undefined, mixedAvailable,
    mixedFailed: mixedAvailableRead.failed, mixedHeld: coinjoin?.balances.heldFromMixing,
    directAddress: contact === null, recipientPool, dest: contact === null ? address?.route : undefined, shielded: pools.shielded, platform: pools.platform,
    amount: (d) => (shown.phone ? `${shown.brief(d)} ${shown.name}` : shown.withUnit(d)), discreet, acceptsToo: accepts, shieldedHold: pools.shieldedHold,
    live, shieldedSpendsOff: spendsOff,
  });
  // The form starts on a source that can pay (defaultSource.ts), decided once per recipient: coins
  // the user chose (coin control, Tools), a source picked, or an amount typed or set by Max decide it
  // as they are, and a balance read or emptied later never moves it.
  const userPick: PaySource | null = explicit !== null
    ? (explicit === "core" && advanced.coins === "mixed" ? "mixed" : explicit)
    : advanced.coins !== DEFAULT_ADVANCED.coins ? (advanced.coins === "mixed" ? "mixed" : "core") : null;
  // Mixed reads as empty until the mixer's status and what its coins can pay are read: the start
  // waits for them, as for the contact's detail (which can rule Platform out).
  const mixedRead = (coinjoin !== undefined || coinjoinRead.isError) && (typeof mixedDuffs !== "number" || mixedDuffs === 0 || mixedAvailable !== undefined || mixedAvailableRead.failed);
  const coreRead = advanced.coins !== DEFAULT_ADVANCED.coins || available !== undefined || availableRead.failed;
  const sourcesRead = walletBalance !== undefined && coreRead && mixedRead && (contact === null || detail.data !== undefined || detail.isError);
  // The Dash wallet is judged by what the form offers it can pay, its "Available" (`maxSpendable`,
  // capped as `plainOffer` caps it while the mixer runs), or by its row's pool if that read failed.
  const startRows = rows.map((r) => (r.source === "core" && advanced.coins === DEFAULT_ADVANCED.coins ? { ...r, duffs: plainOffer(available, advanced.coins, core?.core, coinjoin?.state) ?? r.duffs } : r));
  const suggested = sourcesRead ? defaultSource(startRows, recipientPool, userPick, contact === null) : null;
  useEffect(() => {
    if (started !== null || sheets.held) return;
    if (recipientPool) {
      if (!suggested || memo) return;
      const unsettled = pools.shieldedEstimating || pools.shieldedHold || shieldedRoute?.pendingShields.length || shieldedFlow.running || shieldedFlow.unseen;
      const keepShielded = recipientPool === "shielded" && suggested.by === "funded" && unsettled;
      setStartedOn({ key: pickKey, choice: keepShielded ? { source: "shielded", by: "recipient" } : suggested });
      return;
    }
    const typed = amountOrigin.current === "user" || amountOrigin.current === "coreMax";
    const choice: SourceChoice | null = userPick !== null ? { source: userPick, by: "user" } : (suggested ?? (typed ? { source: "core", by: "fallback" } : null));
    if (choice === null) return;
    setStartedOn({ key: pickKey, choice });
    if (choice.source === "mixed") setAdvanced((a) => (a.coins === DEFAULT_ADVANCED.coins ? { ...a, coins: "mixed" } : a));
  });
  // Said only while that source can still pay: one that ran out shows its reason instead.
  const chosenForYou = !recipientPool && explicit === null && started?.by === "funded" && source === started.source && chosenReason(rows, source) === null;
  const activity = usePlatformActivity(walletId);
  const { duffs } = amount;
  const revision = `${instance}:${entry.revision}`;
  const balance = useBalancePay({
    walletId, identity, contact, source: balanceSource, duffs, shown, blocked: chosenReason(rows, balanceSource),
    settled: amount.settled && !amount.fiat.error && !scanner.busy,
    basis: balanceSource === "shielded" ? `${pools.shielded}|${pools.shieldedHold?.credits ?? ""}` : `${pools.platform}|${activity.dataUpdatedAt}`,
    recipientRevision: revision,
  });
  const { flow } = balance;
  // From Shielded to the address form's recipient (PayFromShielded.tsx): a Shielded address, or a Dash one.
  const shieldedActive = contact === null && found === null && !external && !platform && source === "shielded";
  const shieldedPayTo = shieldedTo ? { address: address.address, route: "shielded" as const } : null;
  const shielded = useShieldedPay({
    walletId, network, active: shieldedActive, to: shieldedPayTo, coreRecipient: shieldedActive && address?.route === "core" ? address.address : null, text: amount.text, duffs, memo, setAmount: (text) => setAmountFrom("user", text),
    settled: amount.settled && !amount.fiat.error && !scanner.busy,
    blocked: spendsOff ? SHIELDED_SPENDS_COPY.unavailable : multi && more.length > 0 ? t("pay.shielded.oneRecipient") : chosenReason(rows, "shielded"),
  });
  const shieldedFlow = shielded.flow;
  const pair = contact === null && found === null && !external && address ? pairRoute(source, address.route) : null;
  const moveFirst = pair?.kind === "moveFirst" || pair?.kind === "mixedToPlatform";
  const platformPay = platform && source === "platform";
  const routeSource = pair?.kind === "coreToShielded" ? "core" : pair?.kind === "twoStep" && (source === "platform" || source === "shielded") ? source : null;
  const routed = routeSource !== null;
  const routeRowWhy = !routed ? null
    : watchOnly ? t("pay.error.watchOnly")
    : multi && more.length > 0 ? t("pay.route.oneRecipient", { source: sourceLabel(routeSource) })
    : routeSource === "core" && spendsOff ? SHIELDED_SPENDS_COPY.unavailable
    : routeSource === "core" && memo.trim() ? t("pay.route.memo")
    : routeSource === "core" && advanced.coins === "selected" ? t("pay.route.selectedCoins")
    : routeSource === "shielded" ? shielded.problem : chosenReason(rows, routeSource);
  const routeDuffs = routed && amount.settled && !amount.fiat.error && typeof duffs === "number" && duffs > 0 ? duffs : null;
  const routeBlocked = scanner.busy || locked || sheets.held || (routeSource === "core" && rescanHeld);
  const routeQuote = useSendRouteQuote(walletId, !routeBlocked && !routeRowWhy ? routeSource : null, address?.address ?? null, routeDuffs);
  const routeProblem = routeRowWhy ?? (routeDuffs !== null && routeQuote.isError ? routeErrorText(routeQuote.error, "start", { credits: (credits) => shown.withUnit(Number(BigInt(credits) / 1000n)), duffs: shown.withUnit, chain: shown.chain, unit: shown.amountUnit }, routeSource) : null);
  const quote = !routeProblem && !routeBlocked && routed && routeDuffs !== null ? routeQuote.data : undefined;
  const routeTotal = quote ? paymentTotal(quote) : null;
  const [routeConfirm, setRouteConfirm] = useState<PaymentQuote | null>(null);
  // The move into the address's own balance opens Transfer here, as Myself does.
  const openNext = (move: "coreToShielded" | "coreToPlatform" | "shieldedToPlatform" | "platformToShielded" | "shieldedToCore" | "platformToCore" | "coreToMixing" | "mixedToShielded") => {
    if (move === "mixedToShielded") transferFor(b, walletId).startAt("mixed", "shielded");
    else transferFor(b, walletId).start(move);
  };
  const coreForm = !platform && !external && !shieldedActive && !moveFirst && !routed;
  // A send that went out, or may have (a pending result is toasted and dropped at once), clears the form
  // once its sheet is gone, if the form still pays that address. A refusal Back can change keeps it.
  const shieldedSentTo = useRef<string | null>(null);
  const { kind: sentKind, step: sentStep, open: sentOpen, request: sentRequest, error: sentError } = shieldedFlow;
  // The flow is shared with Transfer, which can take it over while Send is hidden: a send from
  // Shielded under way (authorizing at its confirm, or past it) keeps Send from being kept (KeptPage),
  // so the clearing above isn't missed.
  const shieldedSending = sentKind === "send" && ((sentStep !== "form" && sentStep !== "confirm") || shieldedFlow.running);
  useEffect(() => {
    if (sentKind !== "send") return;
    if (sentStep === "running" || sentStep === "done") {
      if (sentRequest?.kind === "send" || sentRequest?.kind === "out") shieldedSentTo.current = sentRequest.to ?? null;
    } else if (sentStep === "confirm" || (sentStep === "refused" && shieldedCanChange(sentError))) shieldedSentTo.current = null;
    else if (sentStep === "form" && !sentOpen && shieldedSentTo.current !== null) {
      if (entryNow.current.address?.address === shieldedSentTo.current) {
        clearAddressForm();
        setAmountFrom("none", "");
      }
      shieldedSentTo.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sentKind, sentStep, sentOpen, sentRequest, sentError]);
  const balanceOpen = flow !== null && (balance.confirmed !== null || flow.step !== "confirm" || flow.running);
  const lost = !!flow?.unresolved;
  const currentFlow = useRef(flow);
  currentFlow.current = flow;
  const settleLost = useCallback(async () => {
    const r = await flow?.recheck();
    if (r && flow === currentFlow.current) setLostFound(resolveText(r));
  }, [flow]);
  // Settled once lost, and again when the engine's lock on the contact goes: a Shielded payout's
  // lost reply waits on that lock.
  useEffect(() => {
    if (lost && !lockHeld) void settleLost();
  }, [lost, lockHeld, settleLost]);
  const lostHeld = !lockHeld && lost;
  const held = lockHeld || lostHeld;
  const shownFound = resolvedLock ?? lostFound;
  const lostSource = flow?.unresolved?.source === "shielded" ? "shielded" : "platform";
  const shownBanner: Banner | null = lostHeld
    ? { kind: "paymentLock", text: t(lostSource === "shielded" ? "pay.contact.banner.paymentLockShielded" : "pay.contact.banner.paymentLockPlatform"), txid: "", source: lostSource }
    : banner;
  const recheck = () => {
    setLostFound(null);
    void settleLost();
    void detail.refetch();
  };

  const recipient: ContactRecipient | ReturnType<typeof recipientOf> | null = !amount.settled || typeof duffs !== "number" || duffs <= 0
    ? null
    : contact !== null && identity !== null
      ? { identity, contact, amount: duffs, subtractFee, note: note.trim() || null }
      : address?.route === "core" ? recipientOf({ address: address.address, amount: duffs, subtractFee, label, message }) : null;
  const rowsSettled = more.every((r) => r.settled);
  const moreRecipients = more.every((r) => r.recipient !== null) ? more.map((r) => r.recipient!) : null;
  const spec = draftSpec(recipient, advanced, multi ? (rowsSettled ? moreRecipients : null) : []);
  const platformSubmitting = useModel(sendFor(b, walletId)).running;
  const hold = locked || held || platformSubmitting || sheets.held || balance.active || shieldedActive || scanner.busy || moveFirst || routed;
  const { estimate, general, notice: estimateNotice, fieldError, ready: estimated, offer } = useEstimate(walletId, draft, spec, advanced, hold, shown, revision);
  const ready = estimated && !amount.fiat.error;
  const notice = sheets.notice ?? estimateNotice;
  const specKey = spec && JSON.stringify([revision, spec]);
  const tryAgain = () => {
    const again = sheets.notice !== null;
    sheets.dismissNotice();
    if (!specKey || hold) return;
    if (again) setReopen({ spec: specKey, at: Date.now() });
    void estimate.refetch();
  };
  const max = useMax(
    walletId,
    advanced,
    shown,
    (text) => {
      setAmountFrom("coreMax", text);
      setSubtractFee(true);
    },
    multi ? more.reduce((n, r) => n + (r.amount ?? 0), 0) : 0,
    multi && !rowsSettled,
    revision,
    () => entryNow.current.address?.route !== "platform" && (sourceNow.current === "core" || sourceNow.current === "mixed"),
    (most) => plainOffer(most, advanced.coins, core?.core, coinjoin?.state) ?? most,
  );
  const [duplicateAsk, setDuplicateAsk] = useState<"review" | "psbt" | null>(null);
  const hasDuplicateAddress = (): boolean => {
    if (!spec || !multi || more.length === 0) return false;
    const addrs = [!isContact(spec.recipient) ? spec.recipient.address : null, ...spec.more.map((r) => r.address)].filter(Boolean);
    return new Set(addrs).size !== addrs.length;
  };
  // Who the payment under review pays, for the sent state.
  const paidTo = useRef<string | null>(null);
  const doReview = (from: "review" | "psbt") => {
    if (!ready || !estimate.data || !spec) return;
    openedBy.current = from;
    // An address payment is named by its address: a label may be a link's own text.
    paidTo.current = isContact(spec.recipient)
      ? (payee?.payee.name ?? null)
      : spec.more.length > 0 ? t("pay.result.toMany", { count: spec.more.length + 1 }) : middleTruncate(spec.recipient.address, 8);
    sheets.dismissNotice();
    sheets.review(confirmedOf(spec.recipient, estimate.data, spec.change, spec.more), spec, contact === null && (from === "psbt" || watchOnly === true));
  };
  const review = (from: "review" | "psbt") => {
    if (hasDuplicateAddress()) {
      setDuplicateAsk(from);
      return;
    }
    doReview(from);
  };
  // A payment the phone's scanner read with an amount: its review opens once it is ready. An edit,
  // a refusal, or a form that pays some other way (a balance, Platform) leaves the form as it is.
  const [scanReview, setScanReview] = useState(() => ui.get().payReview);
  useEffect(() => {
    if (!scanReview) return;
    const id = setTimeout(() => setScanReview(false), 10_000);
    return () => clearTimeout(id);
  }, [scanReview]);
  useEffect(() => {
    if (!scanReview) return;
    if (ui.get().payReview) ui.set({ payReview: false });
    // A name the link claims for the payee is said only on the form: that form is shown, not skipped.
    if (amountOrigin.current !== "link" || linkUsername !== null || estimate.isError || general !== null || amount.fiat.error || (amount.settled && amount.error)) setScanReview(false);
    else if (ready && estimate.data && spec && !hold && phase.kind === "editing" && started !== null && watchOnly !== undefined) {
      setScanReview(false);
      review("review");
    }
  });
  useEffect(() => {
    if (!reopen) return;
    if (reopen.spec !== specKey || estimate.isError || hold) setReopen(null);
    else if (ready && estimate.dataUpdatedAt >= reopen.at) {
      setReopen(null);
      review("review");
    }
  });

  const dexCatalog = useDexAssets(walletId, external !== null && network.kind === "mainnet");
  const externalRawAvailable = useAvailable(walletId, DEFAULT_ADVANCED, sheets.held || external === null);
  const externalChoice = useMemo(() => {
    if (!external) return null;
    if (external.isEvm) {
      return EVM_CHOICES.find((c) => c.assetId === externalAssetId) ?? {
        assetId: external.assetId,
        symbol: external.symbol,
        chain: external.chain,
        chainName: external.chainName,
        label: `${external.symbol} (${external.chainName})`,
      };
    }
    return {
      assetId: external.assetId,
      symbol: external.symbol,
      chain: external.chain,
      chainName: external.chainName,
      label: `${external.symbol} (${external.chainName})`,
    };
  }, [external, externalAssetId]);
  const externalCatalogAsset = useMemo(
    () => (externalChoice ? resolveCatalogAsset(dexCatalog.data?.assets ?? [], externalChoice.assetId, externalChoice) : null),
    [dexCatalog.data?.assets, externalChoice],
  );
  const externalAvailable = plainOffer(externalRawAvailable, DEFAULT_ADVANCED.coins, core?.core, coinjoin?.state);
  const externalMaxBudget = coinjoin && coinjoin.state !== "idle" ? core?.core ?? null : null;
  const externalAmount = useExternalPayAmount({
    walletId,
    externalKey: external ? `${external.address}:${external.externalAmount ?? ""}` : null,
    initialExternalAmount: external?.externalAmount ?? null,
    carryDashText: amount.text.trim(),
    shown,
    catalog: dexCatalog.data,
    catalogPending: dexCatalog.isLoading,
    asset: externalCatalogAsset,
    assetId: externalChoice?.assetId ?? "",
    assetSymbol: externalChoice?.symbol ?? "",
    isMainnet: network.kind === "mainnet",
    discreet,
    available: externalAvailable,
    maxBudget: externalMaxBudget,
    address: external?.address ?? null,
    pending: pendingCore,
  });
  const externalBlocked = !external ? null
    : network.kind !== "mainnet" ? t("pay.external.mainnetOnly")
    : watchOnly ? t("pay.external.watchOnly")
    : externalAmount.waitingForPrice ? externalAmount.unit === "asset" ? t("dex.sell.quoting") : t("pay.external.loadingPrice", { unit: externalAmount.activeUnitLabel })
    : externalAmount.shownError ?? externalAmount.maxError
    ?? (externalAmount.duffs === null || externalAmount.duffs <= 0
      ? t("pay.external.enterAmount", { unit: externalAmount.activeUnitLabel })
      : externalAvailable != null && externalAmount.duffs > externalAvailable
        ? pendingShortfall(externalAmount.duffs, externalAvailable, pendingCore, shown.withUnit) ?? t("pay.external.exceedsBalance")
        : null);
  const continueInDex = () => {
    if (!external || !externalChoice || externalBlocked !== null || externalAmount.duffs === null || externalAmount.duffs <= 0) return;
    navigate("swap", {
      dexPrefill: {
        direction: "sell",
        assetId: externalChoice.assetId,
        chain: externalChoice.chain,
        symbol: externalChoice.symbol,
        address: external.address,
        dashDuffs: externalAmount.duffs,
        max: externalAmount.max,
        maxBudget: externalMaxBudget,
        externalAmount: externalAmount.unit === "asset" ? externalAmount.normalizedAssetAmount : null,
      },
    });
    // The payment is Swap's now: Send, kept, must not offer it again.
    clearAll();
  };

  // What the phone's Options row holds, on its second line: only what was chosen; nothing chosen, no line.
  const optionsNote = [
    subtractFee && !balance.active ? t("pay.options.feeFromAmount") : null,
    (contact ? note.trim() : label.trim() || message.trim()) ? t("pay.options.note") : null,
    more.length > 0 ? t("pay.options.recipients", { count: more.length }) : null,
    advanced.coins === "selected" || advanced.fee.kind === "custom" || advanced.changeAddress !== null ? t("pay.options.advanced") : null,
  ].filter(Boolean).join(" · ") || undefined;

  const footer = routed ? {
    problem: routeProblem,
    fee: quote && routeTotal !== null ? routeTotal - quote.amountDuffs : null,
    total: routeTotal,
    ready: !!quote && !routeQuote.isFetching,
    incomplete: routeDuffs === null,
  } : shieldedActive ? shielded : balance.active ? { ...balance, total: null } : {
    problem: general,
    fee: estimate.data && spec ? estimate.data.fee : null,
    total: estimate.data && spec ? confirmedOf(spec.recipient, estimate.data, spec.change, spec.more).total : null,
    ready,
    incomplete: !spec,
  };
  const amountUnderFrom = address?.route === "shielded";
  const amountFields = (
    <>
      {moveFirst || platformPay ? null : external ? (
        <section className="pay-section">
          <ExternalAmountFields shown={shown} amount={externalAmount} inputRef={bindAmountField} />
          {rescanHeld && <RescanHoldAction text={(externalAmount.error ?? externalAmount.maxError) === null} />}
        </section>
      ) : (
        <section className="pay-section pay-amount-main">
          {shieldedActive ? (
            <BalanceAmount shown={shown} amount={amount} inputRef={bindAmountField} max={shielded.max} error={shielded.maxError} />
          ) : balance.active || routed ? <BalanceAmount shown={shown} amount={amount} inputRef={bindAmountField} /> : (
            <AmountFields shown={shown} amount={amount} max={max} error={fieldError("amount")} available={plainOffer(available, advanced.coins, core?.core, coinjoin?.state)} pending={advanced.coins === "any" ? pendingCore : 0} coins={advanced.coins} subtractFee={subtractFee} onSubtractFee={setSubtractFee} inputRef={bindAmountField} dock={address !== null && !scanReview && amount.text === ""} />
          )}
          {(coreForm || routeSource === "core") && !balance.active && rescanHeld && <RescanHoldAction text={(fieldError("amount") ?? max.error) === null} />}
        </section>
      )}
      {shieldedTo && (shieldedActive || (routeSource === "core" && memo !== "")) && (
        <section className="pay-section">
          <ShieldedMemo memo={memo} onChange={setMemo} />
        </section>
      )}
    </>
  );

  return (
    <div ref={pageKeep}>
      <NotKept when={sheets.inFlight || shieldedSending || platformSendMayLand(walletId)} />
      <form className="pay-form pay-panel card-l1" data-testid={contact === null ? "pay-address-form" : "pay-contact-form"} aria-label={t("pay.recipient.form")} onPointerDown={() => setScanReview(false)} onSubmit={(e) => {
        e.preventDefault();
        if (sheets.held) return;
        if (external) {
          continueInDex();
        } else if (moveFirst) {
          return;
        } else if (routed) {
          if (quote && !routeQuote.isFetching) setRouteConfirm(quote);
        } else if (shieldedActive) {
          if (shielded.ready) shielded.review();
        } else if (balance.active) {
          if (!held && balance.ready) balance.review();
        } else if (!platform) review("review");
      }}>
        <section className="pay-section">
          <RecipientField
            walletId={walletId}
            network={network.dirName}
            owner={owner}
            retryOwner={retryOwner}
            inputRef={recipientField}
            text={entry.text}
            address={address}
            external={external}
            contact={payee}
            found={found}
            disabled={phase.kind !== "editing" || balanceOpen || platformSubmitting}
            addressError={addrError ?? fieldError("address")}
            shieldedHint={shieldedTo && !spendsOff}
            scanner={scanner}
            onText={changeRecipient}
            onValidation={validate}
            onAddress={(next, input) => {
              const current = entryNow.current;
              if (current.address !== null || current.text.trim() !== input || scanner.busy || contact !== null || found !== null) return;
              updateEntry({ ...current, text: next.address, address: next });
              if (next.route === "platform" && amountOrigin.current === "coreMax") setAmountFrom("none", "");
              fillRequest(next);
              if (next.username !== null) setLinkUsername(next.username);
            }}
            onExternal={(match, input) => {
              const current = entryNow.current;
              if (current.address !== null || current.text.trim() !== input || scanner.busy || contact !== null || found !== null) return;
              updateEntry({ ...current, text: match.address });
              setExternal(match);
              setExternalAssetId(match.assetId);
              requestAnimationFrame(() => amountField.current?.focus());
            }}
            onContact={pickContact}
            onFound={pickUser}
            onAddressBook={() => { scanner.dismiss(); setPicking(true); }}
            onMyself={contact === null ? () => transferFor(b, walletId).start(undefined) : undefined}
            onSaved={chooseSaved}
            onClear={() => {
              if (external) setAmountFrom("none", "");
              clearAddress();
              focusRecipient();
            }}
          />
          {external && externalChoice && (
            <div className="pay-external-banner" data-testid="pay-external-banner">
              <div className="pay-external-head">
                <Chip tone="info">{t("pay.external.detected", { chain: externalChoice.chainName, symbol: externalChoice.symbol })}</Chip>
              </div>
              <p className="field-hint">{t("pay.external.subtitle", { symbol: externalChoice.symbol })}</p>
              {external.isEvm && (
                <FormField label={t("pay.external.networkAsset")}>
                  {(p) => (
                    <SelectMenu
                      label={t("pay.external.networkAsset")}
                      describedBy={p["aria-describedby"]}
                      invalid={p["aria-invalid"]}
                      testId="pay-external-evm-select"
                      value={externalAssetId}
                      options={EVM_CHOICES.map((c) => ({ value: c.assetId, label: c.label }))}
                      onChange={setExternalAssetId}
                    />
                  )}
                </FormField>
              )}
              {external.externalAmount && (
                <p className="field-hint" data-testid="pay-external-uri-amount">
                  {t("pay.external.uriAmountHint", { amount: external.externalAmount, symbol: external.symbol })}
                </p>
              )}
            </div>
          )}
          {linkUsername !== null && <p className="placeholder-note verbatim" data-testid="pay-username">{t("pay.toAddress.linkUsername", { username: `@${linkUsername}` })}</p>}
        </section>
        {contact && shownBanner && <PayBanner banner={shownBanner} contact={contact} checking={lostHeld ? !!flow?.checking : resolve.isPending} onCheck={lostHeld ? recheck : check} retry={() => void detail.refetch()} />}
        {contact && notice && !held && !balance.active && <PayBanner banner={notice} contact={contact} checking={estimate.isFetching || reopen !== null} onCheck={check} retry={tryAgain} actionRef={retryButton} />}
        {contact && <ActionLine ok={shownFound?.resolved ?? true} text={shownFound?.text ?? null} testId="pay-lock-resolve" />}
        {found && owner.kind === "identity" && (
          <FoundUser walletId={walletId} identity={owner.identity} network={network} hit={found} onPay={(payee) => pickContact({ payee })} onBack={() => { changeRecipient(lastSearch.current); focusRecipient(); }} />
        )}
        {!held && !found && (
          <>
            {!amountUnderFrom && amountFields}
            {!external && multi && more.map((row, i) => (
              <div key={row.id} hidden={platform}>
                <MoreRecipient
                  row={row}
                  number={i + 2}
                  network={network}
                  shown={shown}
                  shieldedRoute={shieldedRoute !== null && !spendsOff}
                  fieldError={(f) => fieldError(f, i + 1)}
                  onChange={(r, amount, settled) => setMore((rows) => rows.map((x) => (x.id === row.id ? { ...x, recipient: r, amount, settled } : x)))}
                  onSubtractFee={(on) => {
                    if (on) setSubtractFeeFirst(false);
                    setMore((rows) => rows.map((r) => (r.id === row.id ? { ...r, subtractFee: on } : on ? { ...r, subtractFee: false } : r)));
                  }}
                  onRemove={() => setMore((rows) => rows.filter((x) => x.id !== row.id))}
                />
              </div>
            ))}
            {!external && (
              <section className="pay-section">
                <FromStep rows={rows} source={source} onChange={selectSource} chosenForYou={!moveFirst && !platformPay && chosenForYou} onNext={moveFirst ? openNext : undefined} held={shieldedActive ? shielded.held : null} disabled={sheets.held} />
              </section>
            )}
            {amountUnderFrom && amountFields}
            {platformPay && (
              <section className="pay-section pay-amount-main">
                <PayFromPlatform key={revision} walletId={walletId} network={network} to={address.address} amount={amount} onSent={clearAddressForm} recipientBusy={scanner.busy} recipientRevision={revision} payInstance={instance} inputRef={bindAmountField} />
              </section>
            )}
            {coreForm && (
              <div className="pay-options" data-testid="pay-options">
                <FoldOnPhone title={t("pay.options.title")} note={optionsNote} testId="pay-options-fold">
                  {(closeOptions) => compact ? (<>
                    {/* A phone's options are one group of rows; the note and Advanced open their own sheets,
                        so a field never sits under the keyboard and nothing grows in place. */}
                    <InsetGroup testId="pay-options-rows">
                      {!balance.active && (
                        <label className="checkbox-row pay-options-subtract">
                          <input type="checkbox" data-testid="pay-options-subtract-fee" checked={subtractFee} onChange={(e) => setSubtractFee(e.target.checked)} />
                          {t("pay.form.subtractFee")}
                        </label>
                      )}
                      <ActionOnPhone variant="tintedGray" label={t("pay.options.note")} value={(contact ? note : message).trim() || (contact ? "" : label.trim()) || undefined} aria-haspopup="dialog" data-testid="pay-add-note-toggle" onClick={() => {
                        setPhoneLabel(!contact && label !== "");
                        setPhoneSheet("note");
                      }} />
                      {multi && (
                        <ActionOnPhone variant="tintedGray" chevron={false} label={t("pay.more.add")} data-testid="pay-add-recipient" onClick={() => {
                          setMore((rows) => [...rows, { id: nextRow.current++, recipient: null, amount: null, settled: true, subtractFee: false }]);
                          closeOptions();
                        }} />
                      )}
                      {!balance.active && (
                        <ActionOnPhone variant="tintedGray" label={t("pay.form.advanced")} aria-haspopup="dialog" data-testid="pay-more-options-toggle" onClick={() => setPhoneSheet("advanced")} />
                      )}
                      {multi && more.length > 0 && (
                        <ActionOnPhone variant="plainRed" label={t("pay.more.clearAll")} data-testid="pay-clear-all" onClick={() => {
                          closeOptions();
                          clearAll();
                        }} />
                      )}
                    </InsetGroup>
                    {phoneSheet === "note" && (
                      <Sheet title={t("pay.options.note")} width="small" testId="pay-add-note" onClose={() => setPhoneSheet(null)}>
                        <div className="form-stack">
                          {/* The sheet's title names the one field. */}
                          <input
                            aria-label={t("pay.options.note")}
                            data-testid={contact ? "pay-note" : "pay-message"}
                            data-autofocus
                            value={contact ? note : message}
                            autoComplete="off"
                            enterKeyHint="done"
                            onChange={(e) => (contact ? setNote(e.target.value) : setMessageFrom("user", e.target.value))}
                            onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), setPhoneSheet(null))}
                          />
                          {phoneLabel && (
                            <FormField label={t("pay.toAddress.label")} hint={t("pay.toAddress.labelHint")}>
                              {(p) => <input {...p} data-testid="pay-label" value={label} autoComplete="off" enterKeyHint="done" onChange={(e) => setLabelFrom("user", e.target.value)} />}
                            </FormField>
                          )}
                          <div className="sheet-actions">
                            <DashButton variant="filledBlue" size="large" data-testid="pay-add-note-done" onClick={() => setPhoneSheet(null)}>
                              {t("pay.coins.done")}
                            </DashButton>
                          </div>
                        </div>
                      </Sheet>
                    )}
                    {phoneSheet === "advanced" && !balance.active && (
                      <Sheet title={t("pay.form.advanced")} width="small" testId="pay-more-options" onClose={() => setPhoneSheet(null)}>
                        <CoinControl walletId={walletId} network={network} advanced={advanced} onChange={setAdvanced} fee={estimate.data && spec ? estimate.data.fee : null} payAmount={typeof duffs === "number" && more.every((r) => r.amount !== null) ? [duffs, ...more.map((r) => r.amount!)] : null} />
                        {contact === null && (
                          <UnsignedPsbt watchOnly={watchOnly === true} why={reviewBlockedReason(ready, [addrError, inputProblem, fieldError("address"), amount.fiat.error, amount.error, fieldError("amount"), max.error, general], !!spec)} onCreate={() => {
                            setPhoneSheet(null);
                            closeOptions();
                            review("psbt");
                          }} buttonRef={psbtButton} summaryRef={psbtSummary} />
                        )}
                      </Sheet>
                    )}
                  </>) : (<>
                <div className="pay-options-bar">
                  <DashButton variant="tintedGray" size="small" className="pay-option" id={`${instance}-note-toggle`} data-testid="pay-add-note-toggle" aria-expanded={noteShown} aria-controls={`${instance}-note`} onClick={() => setNoteOpen(!noteShown)}>
                    {t("pay.form.addNote")}
                  </DashButton>
                  {multi && (
                    <DashButton variant="tintedGray" size="small" className="pay-option is-add" data-testid="pay-add-recipient" onClick={() => {
                      setMore((rows) => [...rows, { id: nextRow.current++, recipient: null, amount: null, settled: true, subtractFee: false }]);
                      closeOptions();
                    }}>
                      {t("pay.more.add")}
                    </DashButton>
                  )}
                  {!balance.active && (
                    <DashButton variant="tintedGray" size="small" className="pay-option" id={`${instance}-advanced-toggle`} data-testid="pay-more-options-toggle" aria-expanded={optionsShown} aria-controls={`${instance}-advanced`} onClick={() => setOptionsOpen(!optionsShown)}>
                      {t("pay.form.advanced")}
                    </DashButton>
                  )}
                  {multi && more.length > 0 && (
                    <DashButton variant="tintedGray" size="small" className="pay-clear-all" data-testid="pay-clear-all" onClick={() => {
                      closeOptions();
                      clearAll();
                    }}>
                      {t("pay.more.clearAll")}
                    </DashButton>
                  )}
                </div>
                <div className="pay-options-panel" id={`${instance}-note`} role="group" aria-labelledby={`${instance}-note-toggle`} data-testid="pay-add-note" hidden={!noteShown}>
                  {contact ? (
                    <FormField label={t("pay.contact.note")} hint={t("pay.contact.noteHint")}>
                      {(p) => <input {...p} data-testid="pay-note" value={note} autoComplete="off" onChange={(e) => setNote(e.target.value)} />}
                    </FormField>
                  ) : (
                    <>
                      <FormField label={t("pay.toAddress.label")} hint={t("pay.toAddress.labelHint")}>
                        {(p) => <input {...p} data-testid="pay-label" value={label} autoComplete="off" onChange={(e) => setLabelFrom("user", e.target.value)} />}
                      </FormField>
                      <FormField label={t("pay.toAddress.message")} hint={t("pay.toAddress.messageHint")}>
                        {(p) => <input {...p} data-testid="pay-message" value={message} autoComplete="off" onChange={(e) => setMessageFrom("user", e.target.value)} />}
                      </FormField>
                    </>
                  )}
                </div>
                {!balance.active && (
                  <div className="pay-options-panel" id={`${instance}-advanced`} role="group" aria-labelledby={`${instance}-advanced-toggle`} data-testid="pay-more-options" hidden={!optionsShown}>
                    <CoinControl walletId={walletId} network={network} advanced={advanced} onChange={setAdvanced} fee={estimate.data && spec ? estimate.data.fee : null} payAmount={typeof duffs === "number" && more.every((r) => r.amount !== null) ? [duffs, ...more.map((r) => r.amount!)] : null} />
                    {contact === null && (
                      <UnsignedPsbt watchOnly={watchOnly === true} why={reviewBlockedReason(ready, [addrError, inputProblem, fieldError("address"), amount.fiat.error, amount.error, fieldError("amount"), max.error, general], !!spec)} onCreate={() => {
                        closeOptions();
                        review("psbt");
                      }} buttonRef={psbtButton} summaryRef={psbtSummary} />
                    )}
                  </div>
                )}
                  </>)}
                </FoldOnPhone>
              </div>
            )}
            {external ? (
              <div className="pay-footer" data-testid="pay-external-footer">
                <div className="pay-footer-text" aria-live="polite">
                  {externalBlocked && (
                    <span className="field-hint" id="pay-external-reason" role="status">
                      {externalBlocked}
                    </span>
                  )}
                </div>
                <DashButton
                  type="submit"
                  variant="filledBlue"
                  size="large"
                  data-testid="pay-continue-dex"
                  disabled={externalBlocked !== null}
                  why={externalBlocked ?? undefined}
                  whyId="pay-external-reason"
                >
                  {t("pay.external.continueInDex")}
                </DashButton>
              </div>
            ) : !platform && !moveFirst && (
              <PayFooter
                form={contact ? "contact" : "address"}
                reviewLabel={!routed && contact === null && watchOnly ? t("pay.toAddress.reviewPsbt") : t("pay.form.review")}
                problem={footer.problem}
                offer={routed || shieldedActive || balance.active || offer === null || !amount.settled ? null : { amount: offer, accept: () => setSubtractFee(true) }}
                fee={footer.fee}
                total={footer.total}
                shown={shown}
                ready={footer.ready}
                incomplete={footer.incomplete}
                reviewRef={reviewButton}
              />
            )}
          </>
        )}
      </form>
      {contact === null && !platform && <HeldPlatformSend walletId={walletId} network={network} />}
      {contact === null && <RouteLines walletId={walletId} network={network} />}
      {contact === null && <RouteSheet walletId={walletId} network={network} />}
      {contact === null && <TransferSheet walletId={walletId} network={network} />}
      {routeConfirm && (
        <RouteConfirmSheet
          quote={routeConfirm}
          walletId={walletId}
          network={network}
          onClose={(started) => {
            setRouteConfirm(null);
            if (started) {
              clearAddressForm();
              setAmountFrom("none", "");
            }
          }}
        />
      )}
      <ShieldedSheet flow={shieldedFlow} walletId={walletId} network={network} status={shielded.status} />
      {picking && (
        <AddressBookPicker walletId={walletId} network={network} purpose="send" onChoose={(address, name) => {
          chooseSaved(address, name);
          setPicking(false);
        }} onClose={() => setPicking(false)} />
      )}
      {phase.kind === "confirm" && (
        <ConfirmSheet
          confirmed={phase.confirmed}
          spec={phase.spec}
          coins={advanced}
          walletId={walletId}
          network={network}
          draft={draft}
          unsigned={phase.unsigned}
          returnFocus={backToForm}
          onCancel={sheets.cancel}
          onOutcome={sheets.outcome}
          onSend={sheets.begin}
          contact={identity !== null && payee ? {
            identity, payee: payee.payee, acceptsToo: accepts,
            onAccepted: () => {
              setAcceptedContact(contact);
              refreshAfter(client, walletId, identity, ["contacts"]);
            },
          } : undefined}
        />
      )}
      {identity !== null && contact !== null && payee && flow && balanceOpen && (
        <BalancePaySheet
          flow={flow}
          quote={balance.confirmed}
          name={payee.payee.name}
          sub={payee.payee.sub ?? shortId(contact)}
          before={activity.data}
          note={note.trim() || null}
          shown={shown}
          retrying={balance.retrying}
          onRetry={() => void balance.retry()}
          onClose={(paid) => {
            const unknown = flow.outcome?.state === "pending" ? flow.outcome.reference : null;
            const paidFrom = balance.confirmed?.source ?? "platform";
            balance.close();
            if (unknown !== null)
              client.setQueryData<ContactDetailInfo>([...keys.contactsAll(walletId), "detail", identity, contact], (d) =>
                d && !d.paymentLock ? { ...d, paymentLock: { txid: unknown, since: Math.floor(Date.now() / 1000), source: paidFrom, reference: unknown } } : d,
              );
            if (paid) {
              setAmountFrom("none", "");
              setNote("");
              resetSource();
            }
            refreshAfter(client, walletId, identity, ["contacts"]);
            backToForm()?.focus();
          }}
        />
      )}
      {phase.kind === "sending" && !phase.dismissed && <SendingSheet sending={phase.sending} network={network} onClose={sheets.cancel} />}
      {phase.kind === "result" && !sentInBackground && (
        <ResultSheet outcome={phase.outcome} network={network} draft={draft} to={paidTo.current} returnFocus={backToForm} retrying={phase.retrying} onRetry={sheets.retry} onDone={sheets.done} />
      )}
      {duplicateAsk !== null && (
        <QuestionSheet
          title={t("pay.duplicate.title")}
          text={t("pay.duplicate.text")}
          confirm={t("pay.duplicate.yes")}
          testId="pay-duplicate-confirm"
          confirmTestId="pay-duplicate-yes"
          onConfirm={() => doReview(duplicateAsk)}
          onClose={() => setDuplicateAsk(null)}
        />
      )}
    </div>
  );
}
