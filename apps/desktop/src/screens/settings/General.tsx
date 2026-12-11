// Settings ▸ General (QT-135…141, QT-075, IOS-104…106): the display settings (saved as they
// change, D2), dust protection, the username in payment requests (DP3-03b), the window's network
// (D6), local currency (MP-01), the language (MP-14), the rows that come later (D7) and Reset
// Options (D8).

import { useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import type { NetworkInfo, MasternodesItem, ThemeName, UiSettings } from "../../api/generated/types";
import { keys, useBackend, useDustProtection, useNodeInfo, useSpendUnconfirmedChange } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { DEFAULT_PREFS, useUi } from "../../app/ui";
import { useTurnOnGovernance } from "../../governance/queries";
import { DashButton } from "../../components/basics";
import { NetworkPicker, useNetworkPicker } from "../../components/networkPicker";
import { networkName } from "../../network/choice";
import { CopyValue, DetailRow } from "../../components/detail";
import { QuestionSheet, Sheet } from "../../components/sheet";
import { byTag, LANGUAGES, systemLanguage, systemLanguages, useT } from "../../i18n";
import { unitDecimals } from "../../format/amount";
import { DECIMAL_PLACES, decimalPlaces, UNIT_OF } from "../../format/display";
import { failureText } from "../../onboarding/model";
import { DEFAULT_DUST, dustThreshold, OptionsText, UNIT_CHOICES } from "../../settings/options";
import { savePrefs, settledPending } from "../../settings/prefs";
import { SettingsDashPayCard } from "../dashpay/MyProfile";
import { Done, Hint, NotYetRow, pendingText, Problem, SettingsCard } from "./parts";
import { LocalCurrencyCard } from "./LocalCurrency";
import { PrivacyCard } from "./Privacy";
import { walletConnectPlatformSupported } from "../../walletconnect/model";
import { device } from "../../app/device";
import { ChoiceOnPhone, RegularOnly, type Choice } from "../../components/adaptive";

const THEMES: { theme: ThemeName | null; label: "themeSystem" | "themeLight" | "themeDark"; id: string }[] = [
  { theme: null, label: "themeSystem", id: "system" },
  { theme: "light", label: "themeLight", id: "light" },
  { theme: "dark", label: "themeDark", id: "dark" },
];

/** The display settings as the controls show them, and their save; the problem says when dw-app
 * could not write them. A change shows at once, while its save is out (D36). */
export function useSavePrefs() {
  const backend = useBackend();
  const launch = useLaunch();
  const saved = useUi((s) => s.prefs);
  const [pending, setPending] = useState<Partial<UiSettings>>({});
  const [problem, setProblem] = useState<string | null>(null);
  /** Resolves to whether dw-app wrote the change; a failure shows `problem`. */
  const save = (patch: Partial<UiSettings>) => {
    setPending((p) => ({ ...p, ...patch }));
    return savePrefs(backend, launch, patch)
      .then(
        () => {
          setProblem(null);
          return true;
        },
        () => {
          setProblem(OptionsText.settingsNotSaved);
          return false;
        },
      )
      .finally(() => setPending((p) => settledPending(p, patch)));
  };
  const prefs = useMemo(() => ({ ...saved, ...pending }), [saved, pending]);
  return { prefs, save, problem };
}

export function GeneralTab({ network }: { network: NetworkInfo }) {
  const t = useT();
  const launch = useLaunch();
  const { prefs, save, problem } = useSavePrefs();
  // Decimal places count in the chosen unit, at most its own decimals; a unit with one choice or
  // none (μDASH, duffs) has no row.
  const places = DECIMAL_PLACES.filter((n) => n <= unitDecimals(UNIT_OF[prefs.unit]));
  const [resetting, setResetting] = useState(false);
  const [resetDone, setResetDone] = useState(false);
  const id = useId();
  return (
    <>
      <SettingsCard title={t("settings.general.display")} testId="settings-display">
        <Problem text={problem} testId="settings-not-saved" />
        <ChoiceOnPhone
          title={t("settings.general.appearance")}
          choices={THEMES.map((theme) => ({ value: theme.theme, label: t(`settings.general.${theme.label}`), testId: `settings-theme-${theme.id}` }))}
          current={prefs.theme}
          onPick={(theme) => void save({ theme })}
          testId="settings-theme-row"
        >
        <div className="settings-row">
          <span className="settings-row-title" id={`${id}-theme`}>
            {t("settings.general.appearance")}
          </span>
          <div className="segmented" role="group" aria-labelledby={`${id}-theme`}>
            {THEMES.map((theme) => (
              <button
                key={theme.id}
                type="button"
                className="segment"
                data-testid={`settings-theme-${theme.id}`}
                aria-pressed={prefs.theme === theme.theme}
                onClick={() => void save({ theme: theme.theme })}
              >
                {t(`settings.general.${theme.label}`)}
              </button>
            ))}
          </div>
        </div>
        </ChoiceOnPhone>
        {launch.theme !== null && (
          <RegularOnly>
            <Hint>{t(launch.theme === "dark" ? "settings.general.themeForced.dark" : "settings.general.themeForced.light")}</Hint>
          </RegularOnly>
        )}
        <ChoiceOnPhone
          title={t("settings.general.unit")}
          choices={UNIT_CHOICES.map((u) => ({ value: u.unit, label: u.label, testId: `settings-unit-${u.unit}` }))}
          current={prefs.unit}
          onPick={(unit) => void save({ unit })}
          testId="settings-unit-row"
        >
        <div className="settings-row">
          <span className="settings-row-title" id={`${id}-unit`}>
            {t("settings.general.unit")}
          </span>
          <div className="segmented" role="group" aria-labelledby={`${id}-unit`}>
            {UNIT_CHOICES.map((u) => (
              <button
                key={u.unit}
                type="button"
                className="segment"
                data-testid={`settings-unit-${u.unit}`}
                aria-pressed={prefs.unit === u.unit}
                onClick={() => void save({ unit: u.unit })}
              >
                {u.label}
              </button>
            ))}
          </div>
        </div>
        </ChoiceOnPhone>
        {places.length > 1 && (
          <ChoiceOnPhone
            title={t("settings.general.decimals")}
            choices={places.map((n) => ({ value: n, label: String(n), testId: `settings-decimals-${n}` }))}
            current={Math.min(decimalPlaces(prefs.decimalDigits), places[places.length - 1])}
            onPick={(decimalDigits) => void save({ decimalDigits })}
            note={t("settings.general.decimalsHint")}
            testId="settings-decimals-row"
          >
            <div className="settings-row">
              <span className="settings-row-title" id={`${id}-decimals`}>
                {t("settings.general.decimals")}
              </span>
              <div className="segmented" role="group" aria-labelledby={`${id}-decimals`} aria-describedby={`${id}-decimals-hint`}>
                {places.map((n) => (
                  <button
                    key={n}
                    type="button"
                    className="segment"
                    data-testid={`settings-decimals-${n}`}
                    aria-pressed={Math.min(decimalPlaces(prefs.decimalDigits), places[places.length - 1]) === n}
                    onClick={() => void save({ decimalDigits: n })}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <Hint id={`${id}-decimals-hint`}>{t("settings.general.decimalsHint")}</Hint>
          </ChoiceOnPhone>
        )}
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-subtract-fee"
            checked={prefs.subtractFeeByDefault}
            onChange={(e) => void save({ subtractFeeByDefault: e.target.checked })}
          />
          {t("settings.general.subtractFee")}
        </label>
        <LanguageRow choice={prefs.language} save={save} />
        <ShowMasternodesRow choice={prefs.masternodesItem} save={save} />
      </SettingsCard>
      <LocalCurrencyCard />
      <SettingsCard title={t("giftCards.title")} testId="settings-gift-cards">
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-gift-cards-piggycards"
            checked={prefs.giftCardsNetworks.includes(network.dirName)}
            aria-describedby={`${id}-gift-cards-hint`}
            onChange={(e) => void save({
              giftCardsNetworks: e.target.checked
                ? [...prefs.giftCardsNetworks, network.dirName]
                : prefs.giftCardsNetworks.filter((name) => name !== network.dirName),
            })}
          />
          {t("giftCards.enable")}
        </label>
        <Hint id={`${id}-gift-cards-hint`}>{t("giftCards.settingHint")}</Hint>
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-gift-cards-ctx"
            checked={prefs.ctxGiftCardsNetworks.includes(network.dirName)}
            onChange={(e) => void save({
              ctxGiftCardsNetworks: e.target.checked
                ? [...prefs.ctxGiftCardsNetworks, network.dirName]
                : prefs.ctxGiftCardsNetworks.filter((name) => name !== network.dirName),
            })}
          />
          {t("giftCards.ctxEnable")}
        </label>
        <Hint>{t("giftCards.ctxSettingHint")}</Hint>
        <label className="checkbox-row">
          <input
            type="checkbox"
            data-testid="settings-gift-cards-bitrefill"
            checked={prefs.bitrefillGiftCardsNetworks.includes(network.dirName)}
            onChange={(e) => void save({
              bitrefillGiftCardsNetworks: e.target.checked
                ? [...prefs.bitrefillGiftCardsNetworks, network.dirName]
                : prefs.bitrefillGiftCardsNetworks.filter((name) => name !== network.dirName),
            })}
          />
          {t("giftCards.bitrefillEnable")}
        </label>
        <Hint>{t("giftCards.bitrefillSettingHint")}</Hint>
      </SettingsCard>
      <WalletCard />
      {walletConnectPlatformSupported() && network.kind === "testnet" && (
        <SettingsCard title={t("walletconnect.title")} testId="settings-walletconnect">
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="settings-walletconnect-toggle"
              checked={prefs.walletConnectNetworks.includes("testnet")}
              aria-describedby={`${id}-walletconnect-hint`}
              onChange={(e) => void save({
                walletConnectNetworks: e.target.checked
                  ? [...prefs.walletConnectNetworks.filter((name) => name !== "testnet"), "testnet"]
                  : prefs.walletConnectNetworks.filter((name) => name !== "testnet"),
              })}
            />
            {t("walletconnect.enable")}
          </label>
          <Hint id={`${id}-walletconnect-hint`}>{t("walletconnect.settingHint")}</Hint>
        </SettingsCard>
      )}
      <DustCard />
      <PrivacyCard />
      <NetworkCard />
      {/* A phone has the profile at the top of More. */}
      <RegularOnly>
        <SettingsDashPayCard />
        <SettingsCard title={t("settings.general.comingSoon")} testId="settings-not-yet">
          <NotYetRow testId="settings-notifications" title={t("settings.general.notifications")} why={t("settings.general.notificationsWhy")} />
          {device.info.capabilities.launchAtLogin && <NotYetRow testId="settings-start-on-login" title={t("settings.general.startOnLogin")} why={t("settings.general.startOnLoginWhy")} />}
          <NotYetRow testId="settings-proxy" title={t("settings.general.proxy")} why={t("settings.general.proxyWhy")} />
        </SettingsCard>
      </RegularOnly>
      <SettingsCard title={t("settings.general.resetCard")} testId="settings-reset-card">
        <Done text={resetDone ? OptionsText.resetDone : null} testId="settings-reset-done" />
        <DashButton variant="plainRed" data-testid="settings-reset" onClick={() => setResetting(true)}>
          {t("settings.general.resetOptions")}
        </DashButton>
      </SettingsCard>
      {resetting && (
        <Sheet title={OptionsText.resetTitle} width="small" testId="settings-reset-sheet" onClose={() => setResetting(false)}>
          <p className="sheet-text">{OptionsText.resetMessage}</p>
          <Problem text={problem} testId="settings-reset-error" />
          <div className="sheet-actions">
            <DashButton variant="tintedGray" data-autofocus onClick={() => setResetting(false)}>
              {t("common.cancel")}
            </DashButton>
            <DashButton
              variant="filledBlue"
              data-testid="settings-reset-confirm"
              // Reset Options (QT-141, D8): every display setting back to its default.
              onClick={() =>
                // A failed save keeps the sheet open with the problem.
                void save(DEFAULT_PREFS).then((saved) => {
                  if (!saved) return;
                  setResetting(false);
                  setResetDone(true);
                })
              }
            >
              {t("settings.general.reset")}
            </DashButton>
          </div>
        </Sheet>
      )}
    </>
  );
}

/** Spend unconfirmed change (QT-065): on by default, matching Dash Core. */
function WalletCard() {
  const t = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const id = useId();
  const setting = useSpendUnconfirmedChange();
  const [turning, setTurning] = useState<boolean | null>(null);
  if (setting.isPending) return null;
  const on = turning ?? (setting.data !== false);
  return (
    <SettingsCard title={t("settings.general.wallet")} testId="settings-wallet">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="settings-spend-unconfirmed"
          checked={on}
          disabled={turning !== null}
          onChange={(e) => {
            const want = e.target.checked;
            setTurning(want);
            void backend
              .setSpendUnconfirmedChange(want)
              .then(() => client.invalidateQueries({ queryKey: keys.spendUnconfirmedChange }))
              .catch(() => undefined)
              .finally(() => setTurning(null));
          }}
        />
        {t("settings.general.spendUnconfirmedChange")}
      </label>
      <Hint id={`${id}-spend-hint`}>{t("settings.general.spendUnconfirmedChangeHint")}</Hint>
    </SettingsCard>
  );
}

/** A phone's dust thresholds: round steps, and the one saved when it is none of them. */
const DUST_STEPS = [DEFAULT_DUST, 10_000, 100_000, 1_000_000];
const dustChoices = (saved: number) => (DUST_STEPS.includes(saved) ? DUST_STEPS : [...DUST_STEPS, saved].sort((a, b) => a - b));

/** Dust attack protection (QT-075): the engine's, saved with its own button (a phone picks a step). */
function DustCard() {
  const t = useT();
  const backend = useBackend();
  const client = useQueryClient();
  const dust = useDustProtection();
  const [text, setText] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The box as clicked, until the engine has answered (D36). */
  const [turning, setTurning] = useState<boolean | null>(null);
  const id = useId();
  if (dust.isPending) return null;
  const current = dust.data ?? null;
  const on = turning ?? current !== null;
  const shown = text ?? String(current ?? DEFAULT_DUST);
  const apply = async (threshold: number | null) => {
    setProblem(null);
    try {
      await backend.setDustProtection(threshold);
      setText(null);
      await client.invalidateQueries({ queryKey: keys.dust });
    } catch (e) {
      setProblem(failureText(e));
    }
  };
  return (
    <SettingsCard title={t("settings.general.dust")} testId="settings-dust">
      {dust.isError && <Problem text={failureText(dust.error)} testId="settings-dust-error" />}
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid="settings-dust-on"
          checked={on}
          // One save at a time: a second click's answer could arrive first (D36).
          disabled={turning !== null}
          onChange={(e) => {
            const want = e.target.checked;
            const t = dustThreshold(shown);
            setTurning(want);
            void apply(want ? (typeof t === "number" ? t : DEFAULT_DUST) : null).finally(() => setTurning(null));
          }}
        />
        {t("settings.general.dustOn")}
      </label>
      <ChoiceOnPhone
        title={t("settings.general.dustThreshold")}
        choices={dustChoices(current ?? DEFAULT_DUST).map((n) => ({ value: n, label: t("settings.general.dustDuffs", { amount: n.toLocaleString() }), testId: `settings-dust-${n}` }))}
        current={current ?? DEFAULT_DUST}
        onPick={(n) => {
          setTurning(true);
          void apply(n).finally(() => setTurning(null));
        }}
        disabled={!on || turning !== null}
        testId="settings-dust-row"
      >
      <form
        className="settings-inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          const t = dustThreshold(shown);
          if (typeof t === "string") return setProblem(t);
          void apply(t);
        }}
      >
        <div className="form-field">
          <label htmlFor={`${id}-dust`}>{t("settings.general.dustThreshold")}</label>
          <input
            id={`${id}-dust`}
            data-testid="settings-dust-threshold"
            inputMode="numeric"
            autoComplete="off"
            value={shown}
            disabled={!on}
            aria-invalid={problem ? true : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setProblem(null);
            }}
          />
        </div>
        <DashButton type="submit" variant="tintedBlue" data-testid="settings-dust-save" disabled={!on || text === null}>
          {t("common.save")}
        </DashButton>
      </form>
      </ChoiceOnPhone>
      <Problem text={problem} testId="settings-dust-problem" />
    </SettingsCard>
  );
}

/** The window's network and data directory, and the switch to the other one (the 0.1 release
 * plan; D6's switch without a restart, row 74). */
function NetworkCard() {
  const t = useT();
  const { network } = useLaunch();
  const node = useNodeInfo();
  const picker = useNetworkPicker();
  return (
    <SettingsCard title={t("settings.general.network")} testId="settings-network">
      {/* A phone has the picker alone: it names the network it runs. */}
      <RegularOnly>
      <dl className="detail-list settings-details">
        <DetailRow label={t("settings.general.network")} testId="settings-network-name">
          {network.kind === "devnet" ? network.dirName : networkName(network.kind)}
        </DetailRow>
        {device.info.capabilities.fileManager && (
          <DetailRow label={t("settings.general.dataDirectory")} testId="settings-data-dir">
            {node.data ? <CopyValue value={node.data.dataDir} action={t("settings.general.dataDirectoryCopy")} mono ltr /> : pendingText(node)}
          </DetailRow>
        )}
      </dl>
      </RegularOnly>
      <NetworkPicker state={picker} testId="settings-network-choice" />
    </SettingsCard>
  );
}

/** Show Masternodes (MG-00 D2): the sidebar item whatever the wallet holds. Turning it on while
 * governance data is off asks once to load it too (MG-09 D6). */
/** The language of the app's own screens (MP-14): the system's, or one this build ships, each
 * named in its own language. */
function LanguageRow({ choice, save }: { choice: string | null; save: (patch: Partial<UiSettings>) => Promise<boolean> }) {
  const t = useT();
  const id = useId();
  const system = systemLanguage(systemLanguages());
  // A saved tag is bound to its option whatever its case; one this build does not ship gets a row
  // of its own, so it shows and choosing System default clears it.
  const shipped = choice === null ? undefined : byTag(choice);
  const value = choice === null ? "" : (shipped?.tag ?? choice);
  const choices: Choice<string>[] = [
    { value: "", label: t("settings.general.languageSystem", { language: system.name }), testId: "settings-language-system" },
    ...(choice !== null && !shipped ? [{ value: choice, label: t("settings.general.languageUnavailable", { tag: choice }) }] : []),
    ...LANGUAGES.map((l) => ({ value: l.tag, label: l.name, testId: `settings-language-${l.tag}`, lang: l.tag, dir: l.dir })),
  ];
  return (
    <ChoiceOnPhone
      title={t("settings.general.language")}
      choices={choices}
      current={value}
      onPick={(language) => void save({ language: language || null })}
      value={choice === null ? t("settings.general.languageSystemShort", { language: system.name }) : undefined}
      note={t("settings.general.languageHint")}
      testId="settings-language-row"
    >
      <div className="settings-row">
        <label className="settings-row-title" htmlFor={`${id}-language`}>
          {t("settings.general.language")}
        </label>
        <select
          id={`${id}-language`}
          className="settings-select"
          data-testid="settings-language"
          aria-describedby={`${id}-language-hint`}
          value={value}
          onChange={(e) => void save({ language: e.target.value || null })}
        >
          <option value="">{t("settings.general.languageSystem", { language: system.name })}</option>
          {choice !== null && !shipped && <option value={choice}>{t("settings.general.languageUnavailable", { tag: choice })}</option>}
          {LANGUAGES.map((l) => (
            <option key={l.tag} value={l.tag} lang={l.tag} dir={l.dir}>
              {l.name}
            </option>
          ))}
        </select>
      </div>
      <Hint id={`${id}-language-hint`}>{t("settings.general.languageHint")}</Hint>
    </ChoiceOnPhone>
  );
}

const MASTERNODES_ITEM: { item: MasternodesItem; label: "masternodesAuto" | "masternodesOn" | "masternodesOff" }[] = [
  { item: "auto", label: "masternodesAuto" },
  { item: "on", label: "masternodesOn" },
  { item: "off", label: "masternodesOff" },
];

function ShowMasternodesRow({ choice, save }: { choice: MasternodesItem; save: (patch: Partial<UiSettings>) => Promise<boolean> }) {
  const t = useT();
  const id = useId();
  const backend = useBackend();
  const { turnOn } = useTurnOnGovernance();
  const [ask, setAsk] = useState(false);
  const change = async (item: MasternodesItem) => {
    if (!(await save({ masternodesItem: item })) || item !== "on") return;
    if (!(await backend.governanceSyncEnabled().catch(() => true))) setAsk(true);
  };
  return (
    <>
      <ChoiceOnPhone
        title={t("settings.general.showMasternodes")}
        choices={MASTERNODES_ITEM.map((c) => ({ value: c.item, label: t(`settings.general.${c.label}`), testId: `settings-show-masternodes-${c.item}` }))}
        current={choice}
        onPick={(item) => void change(item)}
        note={t("settings.general.showMasternodesHint")}
        testId="settings-show-masternodes-row"
      >
      <div className="settings-row">
        <span className="settings-row-title" id={`${id}-masternodes`}>
          {t("settings.general.showMasternodes")}
        </span>
        <div className="segmented" role="group" aria-labelledby={`${id}-masternodes`} aria-describedby={`${id}-masternodes-hint`}>
          {MASTERNODES_ITEM.map((c) => (
            <button
              key={c.item}
              type="button"
              className="segment"
              data-testid={`settings-show-masternodes-${c.item}`}
              aria-pressed={choice === c.item}
              onClick={() => void change(c.item)}
            >
              {t(`settings.general.${c.label}`)}
            </button>
          ))}
        </div>
      </div>
      <Hint id={`${id}-masternodes-hint`}>{t("settings.general.showMasternodesHint")}</Hint>
      </ChoiceOnPhone>
      {ask && (
        <QuestionSheet
          title={t("settings.general.governanceAskTitle")}
          text={t("settings.general.governanceAskText")}
          confirm={t("settings.general.governanceTurnOn")}
          testId="settings-governance-ask"
          confirmTestId="settings-governance-turn-on"
          onConfirm={turnOn}
          onClose={() => setAsk(false)}
        />
      )}
    </>
  );
}
