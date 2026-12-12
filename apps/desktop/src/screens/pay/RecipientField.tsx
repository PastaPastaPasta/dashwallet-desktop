import { AddressLine } from "../../components/AddressLine";
import { useEffect, useId, useRef, useState, type DragEvent, type KeyboardEvent, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { errorMessage } from "../../api/backend";
import { useBackend } from "../../api/queries";
import { navigate, openPaymentRequest } from "../../app/ui";
import { useDebounced } from "../../app/useDebounced";
import { Chip, DashButton, Glyph, VisuallyHidden } from "../../components/basics";
import { CrossIcon, RoundIconButton } from "../../components/RoundIconButton";
import { CompactOnly } from "../../components/adaptive";
import { middleTruncate } from "../../components/detail";
import { CameraIcon, QrSources } from "../../components/qrSources";
import { ScanScreen } from "../../components/ScanScreen";
import { device } from "../../app/device";
import { useCompact } from "../../app/layout";
import { initials, NETWORK_DEBOUNCE_MS, networkPrefix, relationTitle, SEARCH_DEBOUNCE_MS } from "../../contacts/model";
import { useNetworkSearch, useScreenScanMode } from "../../contacts/queries";
import { shortAddress } from "../../format/tx";
import { useT } from "../../i18n";
import { Avatar } from "../contacts/Avatar";
import { noOwner, payeeOf, pickerHits, pickerListing, searchAnnouncement, type Payee } from "./contact";
import { useFrequentContacts, usePayPicker } from "./contactQueries";
import { SETTLE_MS } from "./form";
import { bareSolanaAllowed, directRecipient, parseRecipientInput, recipientSuggestions, resolveRecipient, savedMatches, type AddressRecipient, type FoundHit } from "./recipient";
import type { ExternalCryptoMatch } from "../../dex/address";
import type { PayScanModel } from "./scan";
import type { ContactsOwner } from "../../contacts/model";

type PickedPayee = { payee: Payee; unverified: boolean };

type Props = {
  walletId: string;
  network: string;
  owner: ContactsOwner;
  retryOwner: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  text: string;
  address: AddressRecipient | null;
  external?: ExternalCryptoMatch | null;
  contact: PickedPayee | null;
  found: FoundHit | null;
  disabled: boolean;
  addressError: string | null;
  shieldedHint: boolean;
  onText: (text: string) => void;
  onValidation: (text: string, problem: string | null) => void;
  onAddress: (address: AddressRecipient, input: string) => void;
  onExternal?: (match: ExternalCryptoMatch, input: string) => void;
  scanner: PayScanModel;
  onContact: (contact: PickedPayee) => void;
  onFound: (hit: FoundHit, input?: string) => void;
  onAddressBook: () => void;
  /** Myself: a move between the wallet's own balances (Transfer), with no address to paste. */
  onMyself?: () => void;
  /** A saved address offered for a typed name that is its label, chosen as Address Book… does. */
  onSaved: (address: string, label: string) => void;
  onClear: () => void;
};

export function RecipientField({
  walletId, network, owner, retryOwner, inputRef, text, address, external = null, contact, found, disabled,
  addressError, shieldedHint, onText, onValidation, onAddress, onExternal, scanner, onContact, onFound, onAddressBook, onMyself, onSaved, onClear,
}: Props) {
  const t = useT();
  const b = useBackend();
  const id = useId();
  const [popup, setPopup] = useState<"search" | "contacts" | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const listbox = useRef<HTMLDivElement>(null);
  const selectedUser = contact ?? (found && {
    payee: payeeOf({ contact: found.identity, alias: null, displayName: found.displayName, username: found.username }),
    unverified: found.unverified,
  });
  const close = () => {
    setPopup(null);
    setActive(null);
  };
  const clear = () => {
    close();
    scanner.dismiss();
    onClear();
  };
  const clearTestId = contact ? "pay-payee-change" : "pay-recipient-clear";

  const scanMode = useScreenScanMode();
  // On a phone the field has its own Paste and Scan, and its suggestions open on focus.
  const phone = useCompact();
  const [scanning, setScanning] = useState(false);
  const [focused, setFocused] = useState(false);
  // A picked user replaces the input, which may unmount focused without a blur.
  useEffect(() => {
    if (selectedUser) setFocused(false);
  }, [selectedUser]);
  const scan = scanner.state;
  const imageOf = (data: DataTransfer | null) => [...(data?.files ?? [])].find((f) => f.type.startsWith("image/"));
  const dropImage = (e: DragEvent<HTMLElement>) => {
    const file = imageOf(e.dataTransfer);
    if (!file || disabled) return;
    e.preventDefault();
    void scanner.imageFile(file);
  };

  const parsed = parseRecipientInput(text);
  const identity = owner.kind === "identity" ? owner.identity : null;
  const check = directRecipient(parsed) && address === null && external === null && !selectedUser && !disabled ? parsed.text : "";
  const checked = useDebounced(check, SETTLE_MS);
  const bareSolana = bareSolanaAllowed(owner);
  const resolution = useQuery({
    queryKey: ["pay-recipient", walletId, network, checked, bareSolana] as const,
    queryFn: () => resolveRecipient(b, walletId, network, parseRecipientInput(checked), bareSolana),
    enabled: check !== "" && check === checked && (parsed.kind !== "userLink" || identity !== null),
    retry: false,
    staleTime: parsed.kind === "userLink" ? 0 : Infinity,
    gcTime: 0,
  });
  const resolved = check && check === checked && !resolution.isFetching && !resolution.isError ? resolution.data : null;
  useEffect(() => {
    if (resolved?.kind === "address") onAddress(resolved, check);
    if (resolved?.kind === "externalCrypto") onExternal?.(resolved.match, check);
    if (resolved?.kind === "user") onFound(resolved.hit, check);
  }, [resolved, check, onAddress, onExternal, onFound]);

  const addressFallback = parsed.kind === "address" && resolved?.kind === "invalid" && !selectedUser && identity !== null;
  const search = parsed.kind === "name" && !selectedUser ? parsed.text : "";
  const localQuery = search || (addressFallback ? parsed.text : "");
  const localText = useDebounced(localQuery.replace(/^@/, ""), SEARCH_DEBOUNCE_MS);
  const prefix = networkPrefix(search.replace(/^@/, ""));
  const lookup = useDebounced(prefix, NETWORK_DEBOUNCE_MS);
  const browsing = popup === "contacts";
  const local = usePayPicker(walletId, browsing || localQuery ? identity : null, browsing ? "" : localText);
  const frequent = useFrequentContacts(walletId, browsing ? identity : null);
  const remote = useNetworkSearch(walletId, identity ?? "", identity && lookup === prefix ? lookup : null);
  const savedBook = useQuery({ queryKey: ["pay-saved-addresses", walletId], queryFn: () => b.addressBook(walletId, "send"), enabled: search !== "" && !disabled, staleTime: 0, retry: false });
  const saved = search ? savedMatches(savedBook.data ?? [], search.replace(/^@/, "")) : [];
  const listing = browsing || localText === localQuery.replace(/^@/, "") ? pickerListing({ data: local.data, placeholder: local.isPlaceholderData, failed: local.isError }) : null;
  const remoteReady = prefix === null || (lookup === prefix && !remote.isFetching && !remote.isPending);
  const hits = remoteReady && !remote.isError && !browsing && search !== "" ? remote.data : undefined;
  const networkHits = listing ? pickerHits(hits, listing) : null;
  const options = listing ? recipientSuggestions(listing, hits) : [];
  const fallbackMatched = addressFallback && options.length > 0;
  const open = !disabled && (browsing || (!selectedUser && !address && popup === "search" && ((identity !== null && (search !== "" || fallbackMatched)) || saved.length > 0)));

  const recent = open && browsing ? (frequent.data ?? []) : [];
  const optionRows: { key: string; payee: Payee; unverified: boolean; reason: string | null; group: string; pick: () => void; address?: string }[] = [
    ...recent.map((c) => ({ key: `recent-${c.contact}`, payee: payeeOf(c), unverified: c.unverified, reason: null, group: "recent", pick: () => onContact({ payee: payeeOf(c), unverified: c.unverified }) })),
    ...options.map((o) => {
      if (o.kind === "contact") {
        const { payee } = o;
        return { key: payee.contact, payee, unverified: payee.unverified, reason: payee.reason, group: o.group, pick: () => onContact({ payee, unverified: payee.unverified }) };
      }
      const { hit } = o;
      const payee = payeeOf({ contact: hit.identity, alias: null, displayName: hit.displayName, username: hit.username });
      return { key: hit.identity, payee, unverified: hit.unverified, reason: hit.relation === "stranger" ? null : relationTitle(hit.relation), group: "network", pick: () => onFound(hit) };
    }),
    ...(browsing ? [] : saved).map((e) => ({
      key: `saved-${e.address}`,
      payee: { contact: "", letters: initials(e.label), name: e.label, sub: shortAddress(e.address) },
      address: e.address,
      unverified: false,
      reason: null,
      group: "saved",
      pick: () => onSaved(e.address, e.label),
    })),
  ];

  useEffect(() => {
    if (!popup) return;
    const dismiss = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const onEscape = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
      if (selectedUser) root.current?.querySelector<HTMLButtonElement>('[data-testid="pay-contacts"]')?.focus();
      else inputRef.current?.focus();
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", onEscape);
    };
  }, [popup, selectedUser !== null]);

  const select = (row: (typeof optionRows)[number]) => {
    scanner.dismiss();
    close();
    row.pick();
  };
  const namesFinished = !browsing && search && ((identity === null && owner.kind !== "starting") || (listing && remoteReady && !remote.isError && !local.isError && options.length === 0));
  const announce = !open || browsing ? null : searchAnnouncement({
    network: prefix !== null,
    networkState: !listing || !remoteReady ? "loading" : remote.isError ? "error" : "done",
    hits: networkHits?.count ?? 0,
    none: namesFinished && prefix !== null && saved.length === 0 ? "anyone" : null,
  });
  const contactLinkNeedsOwner = parsed.kind === "userLink" && identity === null;
  const invalid = fallbackMatched ? null
    : resolved?.kind === "invalid" ? resolved.error
    : check && check === checked && resolution.isError ? errorMessage(resolution.error)
    : contactLinkNeedsOwner ? t("pay.error.noIdentity")
    : namesFinished && saved.length === 0 && !savedBook.isPending ? t("pay.error.invalidAddress")
    : null;
  useEffect(() => onValidation(text, invalid), [text, invalid, onValidation]);
  const error = addressError ?? invalid;
  const checking = !!check && !address && !found && !disabled && !resolved;
  const hasOptions = open && optionRows.length > 0;
  const activeRow = hasOptions ? optionRows.find((row) => row.key === active) : undefined;
  useEffect(() => {
    if (hasOptions && browsing && selectedUser) listbox.current?.focus({ preventScroll: true });
  }, [hasOptions, browsing, selectedUser !== null]);

  const dismissOnEscape = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing || e.key !== "Escape" || !popup) return false;
    e.preventDefault();
    e.stopPropagation();
    close();
    if (selectedUser) root.current?.querySelector<HTMLButtonElement>('[data-testid="pay-contacts"]')?.focus();
    else inputRef.current?.focus();
    return true;
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (dismissOnEscape(e)) return;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && (search || fallbackMatched || browsing)) {
      e.preventDefault();
      if (popup === null) setPopup("search");
      if (optionRows.length === 0) return;
      const index = optionRows.findIndex((row) => row.key === active);
      const next = e.key === "ArrowDown" ? Math.min(index + 1, optionRows.length - 1) : (index < 0 ? optionRows.length - 1 : Math.max(0, index - 1));
      const key = optionRows[next].key;
      setActive(key);
      document.getElementById(`${id}-option-${key}`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (hasOptions && (activeRow || optionRows.length === 1)) select(activeRow ?? optionRows[0]);
    }
  };
  const pasteIn = async () => {
    const pasted = await device.pasteText();
    if (pasted === null) return;
    close();
    scanner.dismiss();
    if (/^(dash|pay):/i.test(pasted)) void scanner.codes([pasted]);
    else {
      onText(pasted);
      setPopup("search");
      inputRef.current?.focus();
    }
  };
  const title = t("pay.toAddress.payTo");
  const warning = selectedUser?.unverified ? t("pay.contact.unverified") : null;
  const ownerNote = owner.kind !== "identity" && owner.kind !== "starting" ? noOwner(owner) : null;
  const groupLabels = {
    recent: t("pay.recipient.recent"),
    contacts: t("pay.contact.groups.contacts"),
    requests: t("pay.contact.groups.requests"),
    network: t("pay.recipient.network"),
    saved: t("pay.recipient.saved"),
  };

  return (
    <div className="form-field pay-recipient" data-testid="pay-recipient" ref={root} onKeyDown={(e) => { dismissOnEscape(e); }} onBlur={(e) => { if (!root.current?.contains(e.relatedTarget)) close(); }} onDragOver={(e) => {
      if ([...e.dataTransfer.items].some((i) => i.kind === "file" && i.type.startsWith("image/"))) e.preventDefault();
    }} onDrop={dropImage}>
      <div className="pay-recipient-head">
        {selectedUser ? <span id={`${id}-label`}>{title}</span> : <label htmlFor={id}>{title}</label>}
        <div className="pay-recipient-actions">
          <DashButton variant="tintedGray" size="small" data-testid="pay-contacts" disabled={disabled} aria-expanded={open && browsing} aria-controls={hasOptions && browsing ? `${id}-options` : undefined} onClick={() => {
            if (open && browsing) return close();
            scanner.dismiss();
            inputRef.current?.focus();
            setActive(null);
            setPopup("contacts");
          }}>
            {t("pay.recipient.contacts")}
          </DashButton>
          <DashButton variant="tintedGray" size="small" data-testid="pay-address-book" disabled={disabled} onClick={() => { close(); onAddressBook(); }}>
            {t("pay.toAddress.addressBook")}
          </DashButton>
          {onMyself && (
            <DashButton variant="tintedGray" size="small" data-testid="pay-myself" disabled={disabled} onClick={() => { close(); scanner.dismiss(); onMyself(); }}>
              {t("pay.recipient.myself")}
            </DashButton>
          )}
          <QrSources
            compact
            testIds={{ camera: "pay-scan-camera", screen: "pay-scan-screen", screenCancel: "pay-scan-screen-cancel", image: "pay-scan-image" }}
            disabled={disabled || scanner.busy}
            onCameraOpen={() => { close(); scanner.dismiss(); }}
            onCodes={(texts) => void scanner.codes(texts)}
            onImage={() => { close(); void scanner.openImage(); }}
            screen={scanMode.data === "picker" ? { capturing: scan.kind === "capturing", onScan: () => { close(); void scanner.screen(); }, onCancel: () => scanner.cancelScreen() } : null}
          />
        </div>
      </div>
      <div className="pay-recipient-entry">
        <div className={`pay-recipient-control${address || external || selectedUser ? " is-picked" : ""}`} data-testid={address || external || selectedUser ? "pay-recipient-chip" : undefined}>
          {selectedUser ? (
            <span className="pay-recipient-person" aria-labelledby={`${id}-label`} data-testid="pay-payee">
              <Avatar letters={selectedUser.payee.letters} identity={selectedUser.payee.contact} />
              <span className="pay-payee-name" data-testid="pay-payee-name">{selectedUser.payee.name}</span>
              {selectedUser.payee.sub && <span className="contact-row-username">{selectedUser.payee.sub}</span>}
              {warning && <Chip tone="warning">{warning}</Chip>}
            </span>
          ) : (
            <input
              id={id}
              ref={inputRef}
              className="verbatim"
              data-testid="pay-address"
              value={text}
              role="combobox"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              enterKeyHint="next"
              spellCheck={false}
              placeholder={t("pay.recipient.placeholder")}
              aria-autocomplete="list"
              aria-controls={hasOptions ? `${id}-options` : undefined}
              aria-expanded={hasOptions}
              aria-activedescendant={activeRow ? `${id}-option-${activeRow.key}` : undefined}
              aria-invalid={!!error}
              aria-describedby={`${id}-feedback`}
              disabled={disabled}
              onChange={(e) => {
                scanner.dismiss();
                setPopup("search");
                setActive(null);
                onText(e.target.value);
              }}
              onFocus={() => {
                setFocused(true);
                if ((search || fallbackMatched) && popup === null) setPopup("search");
                else if (phone && text.trim() === "" && popup === null) setPopup("contacts");
              }}
              onPaste={(e) => {
                const file = imageOf(e.clipboardData);
                if (!file) return;
                e.preventDefault();
                close();
                void scanner.imageFile(file);
              }}
              onKeyDown={onKey}
              onBlur={() => setFocused(false)}
            />
          )}
          {(address || external) && !focused && (
            <CompactOnly>
              {/* What was picked, as a row: what kind of address, its ends, the kind in words. */}
              <span className="pay-recipient-picked" aria-hidden="true">
                <span className={`pay-recipient-icon is-${external ? "external" : address!.route}`}>
                  {!external && address!.route === "core" && <Glyph factor={0.62} />}
                </span>
                <span className="pay-recipient-lines">
                  <bdi className="pay-recipient-short" dir="ltr">
                    {middleTruncate(text.trim(), 10)}
                  </bdi>
                  <span className="pay-recipient-kind" data-testid="pay-recipient-kind">
                    {external ? t("pay.recipient.kind.external", { chain: external.chainName }) : t(`pay.recipient.kind.${address!.route}`)}
                  </span>
                </span>
              </span>
            </CompactOnly>
          )}
          {!selectedUser && !address && !external && (
            <CompactOnly>
              <span className="pay-recipient-tools">
                {device.info.capabilities.pasteText && (
                  <button type="button" className="pay-recipient-tool" data-testid="pay-paste" disabled={disabled || scanner.busy} onMouseDown={(e) => e.preventDefault()} onClick={() => void pasteIn()}>
                    {t("components.scanner.paste")}
                  </button>
                )}
                <button type="button" className="pay-recipient-tool is-scan" data-testid="pay-scan-open" aria-label={t("components.scanner.title")} disabled={disabled || scanner.busy} onClick={() => { close(); scanner.dismiss(); setScanning(true); }}>
                  <CameraIcon />
                </button>
              </span>
            </CompactOnly>
          )}
          {(address || external || selectedUser) && (phone ? (
            <RoundIconButton label={t("pay.recipient.clear")} icon={<CrossIcon />} data-testid={clearTestId} disabled={disabled} onClick={clear} />
          ) : (
            <DashButton variant="tintedGray" size="small" data-testid={clearTestId} disabled={disabled} onClick={clear}>
              {t("pay.recipient.clear")}
            </DashButton>
          ))}
        </div>
        {open && (
          <div className="pay-recipient-popover" data-testid="pay-recipient-popover">
            {browsing && (
              <CompactOnly>
                <div className="pay-recipient-shortcuts">
                  <button type="button" className="pay-shortcut" data-testid="pay-shortcut-address-book" onMouseDown={(e) => e.preventDefault()} onClick={() => { close(); onAddressBook(); }}>
                    <ShortcutIcon kind="book" />
                    {t("pay.recipient.addressBookRow")}
                  </button>
                  {onMyself && (
                    <button type="button" className="pay-shortcut" data-testid="pay-shortcut-myself" onMouseDown={(e) => e.preventDefault()} onClick={() => { close(); scanner.dismiss(); onMyself(); }}>
                      <ShortcutIcon kind="myself" />
                      {t("pay.recipient.myselfLong")}
                    </button>
                  )}
                </div>
              </CompactOnly>
            )}
            {hasOptions && <div
              id={`${id}-options`}
              ref={listbox}
              role="listbox"
              tabIndex={0}
              onKeyDown={onKey}
              aria-activedescendant={activeRow ? `${id}-option-${activeRow.key}` : undefined}
              aria-label={t(browsing ? "pay.recipient.contacts" : "pay.recipient.suggestions")}
            >
              {Object.entries(groupLabels).map(([group, label]) => {
                const groupRows = optionRows.filter((row) => row.group === group);
                return groupRows.length > 0 && (
                  <div key={group} role="group" aria-label={label} data-testid={group === "recent" ? "pay-frequent" : `pay-picker-${group}`}>
                    <div className="pay-option-heading" aria-hidden="true">{label}</div>
                    {groupRows.map((row) => (
                      <div
                        key={row.key}
                        id={`${id}-option-${row.key}`}
                        role="option"
                        aria-selected={activeRow?.key === row.key}
                        data-testid={group === "recent" ? "pay-frequent-chip" : group === "network" ? "network-row" : group === "saved" ? "pay-saved-row" : "pay-picker-row"}
                        data-contact={row.payee.contact || undefined}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => select(row)}
                      >
                        <Avatar letters={row.payee.letters} identity={row.payee.contact || null} />
                        {row.address ? (
                          // A saved address: its name, then the address on one line (AddressLine).
                          <span className="pay-saved-text">
                            <span className="contact-row-name">{row.payee.name}</span>{" "}
                            <AddressLine address={row.address} />
                          </span>
                        ) : (
                          <span>
                            <span className={group === "recent" ? "pay-frequent-name" : "contact-row-name"}>{row.payee.name}</span>
                            {row.payee.sub && <span className="contact-row-username"> {row.payee.sub}</span>}
                          </span>
                        )}
                        {row.unverified && <Chip tone="warning">{t("pay.contact.unverified")}</Chip>}
                        {row.reason && <span className="contact-row-note">{row.reason}</span>}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>}
            {networkHits?.more && prefix !== null && (
              <DashButton variant="tintedBlue" size="small" data-testid="contacts-network-more" onClick={() => navigate("contacts", { addContact: { walletId, query: prefix, hit: null }, contact: null, contactPrefill: null })}>
                {t("contacts.network.more")}
              </DashButton>
            )}
            {identity === null ? (
              owner.kind === "starting" ? <p role="status">{t("pay.contact.starting")}</p> : (
                <div data-testid="pay-contact-none">
                  <p>{ownerNote?.next === "join" ? t("pay.contact.joinLine") : ownerNote?.message ?? ownerNote?.title}</p>
                  {owner.kind === "error" && <DashButton variant="tintedBlue" size="small" onClick={retryOwner}>{t("pay.contact.retry")}</DashButton>}
                  {owner.kind === "join" && owner.reason === null && <DashButton variant="tintedBlue" size="small" data-testid="pay-contact-join" onClick={() => navigate("joinDashPay")}>{t("pay.contact.join")}</DashButton>}
                </div>
              )
            ) : (
              <>
                {(local.isError || (!browsing && remoteReady && remote.isError)) && (
                  <p role="status" data-testid={local.isError ? "pay-picker-error" : "contacts-network-error"}>
                    {t("pay.contact.searchFailed")}{" "}
                    <DashButton size="small" variant="tintedBlue" onClick={() => void (local.isError ? local.refetch() : remote.refetch())}>{t("pay.contact.retry")}</DashButton>
                  </p>
                )}
                {!listing || (!browsing && !remoteReady) ? <p role="status">{t("pay.recipient.checking")}</p> : (
                  <>
                    {browsing && listing.updating && (
                      <p role="status" data-testid="pay-picker-updating">
                        {t("pay.contact.updating")}
                      </p>
                    )}
                    {!local.isError && (browsing || !remote.isError) && optionRows.length === 0 && (!browsing || !listing.updating) && (
                      <p role="status" data-testid={browsing ? "pay-picker-empty" : "pay-picker-none"}>
                        {t(browsing ? "pay.contact.noContacts" : prefix === null ? "pay.contact.keepTyping" : "pay.contact.noOneFound")}
                      </p>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {scanning && phone && (
        <ScanScreen
          testId="pay-scanner"
          onClose={() => setScanning(false)}
          onCodes={async (texts) => {
            await scanner.codes(texts);
            return scanner.state.kind === "failed" ? scanner.state.text : null;
          }}
        />
      )}
      <VisuallyHidden><span role="status" data-testid="pay-search-announce">{announce}</span></VisuallyHidden>
      <div id={`${id}-feedback`} className="pay-recipient-feedback" aria-live="polite" data-testid="pay-scan">
        {error ? <span className="field-error">{error}</span> : shieldedHint ? <span className="field-hint">{t("pay.address.shieldedRoute")}</span> : (
          scan.kind === "reading" || scan.kind === "capturing" ? (
            <span className="pay-scan-hint" data-testid="pay-scan-status">{t(scan.kind === "reading" ? "pay.scan.reading" : "pay.scan.capturing")}</span>
          ) : scan.kind === "failed" ? (
            <span className="field-error" data-testid="pay-scan-error">{scan.text}</span>
          ) : resolved?.kind === "paymentRequest" ? (
            <span className="field-hint pay-request-offer" data-testid="pay-request-offer">
              {resolved.request.host ? t("pay.request.offer", { host: resolved.request.host }) : t("pay.request.offerNoHost")}{" "}
              <DashButton variant="tintedBlue" size="small" data-testid="pay-request-open" onClick={() => openPaymentRequest(resolved.request)}>
                {t("pay.request.open")}
              </DashButton>
            </span>
          ) : (
            checking ? <span className="pay-scan-hint">{t("pay.recipient.checking")}</span> : <span className="pay-scan-hint is-resting">{t(network === "mainnet" ? "pay.scan.hint" : "pay.scan.hintDashOnly")}</span>
          )
        )}
      </div>
    </div>
  );
}

function ShortcutIcon({ kind }: { kind: "book" | "myself" }) {
  return (
    <span className="pay-shortcut-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        {kind === "book" ? (
          <path d="M6 4.5h11a1.5 1.5 0 0 1 1.5 1.5v12a1.5 1.5 0 0 1-1.5 1.5H6a1 1 0 0 1-1-1v-13a1 1 0 0 1 1-1ZM9 4.5v15M11.5 9h4M11.5 12h4" />
        ) : (
          <path d="M7 4.5v15m0 0-3.5-3.5M7 19.5l3.5-3.5M17 19.5v-15m0 0-3.5 3.5M17 4.5l3.5 3.5" />
        )}
      </svg>
    </span>
  );
}
