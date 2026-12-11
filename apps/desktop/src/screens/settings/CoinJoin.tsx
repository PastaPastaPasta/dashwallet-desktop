// Settings ▸ CoinJoin (U-06 D11, QT-046): dash-qt's Options ▸ CoinJoin for the network. The two
// boxes apply as they change, the numbers with one Save (checked against `coinjoin_limits`
// first), Restore defaults after a confirmation. The ranges and defaults are the engine's.

import { useEffect, useId, useState, type FormEvent } from "react";
import type { CoinJoinLimits, CoinJoinSettings, NetworkInfo } from "../../api/generated/types";
import { useBackend, useWallets } from "../../api/queries";
import { useUi } from "../../app/ui";
import { ChoiceOnPhone, StepperOnPhone } from "../../components/adaptive";
import { DashButton } from "../../components/basics";
import { QuestionSheet } from "../../components/sheet";
import { checkSettings, CoinJoinText, formOf, settingsFailureText, type FormField, type SettingsForm } from "../../coinjoin/model";
import { RETURN_COPY, returnToCoreFor } from "../../coinjoin/move";
import { useCoinJoinAmount, useCoinJoinLimits, useCoinJoinSettings, useCoinJoinView, useMaskedAmount, useSaveCoinJoinSettings } from "../../coinjoin/queries";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { ReturnToCoreSheet } from "../coinjoin/ReturnToCoreSheet";
import { Done, Hint, pendingText, Problem, SettingsCard } from "./parts";

const fields = (): { field: FormField; label: string; hint?: string }[] => [
  { field: "rounds", label: CoinJoinText.mixingRounds, hint: CoinJoinText.mixingRoundsTip },
  { field: "targetAmountDash", label: CoinJoinText.targetBalance, hint: CoinJoinText.targetBalanceTip },
  { field: "maxSessions", label: CoinJoinText.parallelSessions, hint: CoinJoinText.parallelSessionsTip },
  { field: "denomsGoal", label: `${CoinJoinText.inputsPerDenomination}: ${CoinJoinText.denomsTarget}` },
  { field: "denomsHardCap", label: `${CoinJoinText.inputsPerDenomination}: ${CoinJoinText.denomsMaximum}`, hint: CoinJoinText.inputsPerDenominationTip },
];

const NONE: Partial<CoinJoinSettings> = {};

/** A phone's values for the fields a stepper would take too long to reach: round steps inside the
 * engine's range, and the one in the form when it is none of them. */
const PRESETS: Partial<Record<FormField, number[]>> = {
  targetAmountDash: [10, 100, 1_000, 10_000, 100_000],
  denomsGoal: [25, 50, 100, 250, 500],
  denomsHardCap: [100, 300, 500, 1_000, 5_000],
};

function presets(field: FormField, shown: number, [min, max]: [number, number]): number[] {
  const steps = (PRESETS[field] ?? []).filter((n) => n >= min && n <= max);
  return Number.isSafeInteger(shown) && !steps.includes(shown) ? [...steps, shown].sort((a, b) => a - b) : steps;
}

const range = (field: FormField, l: CoinJoinLimits): [number, number] =>
  field === "rounds" ? [l.minRounds, l.maxRounds] : field === "maxSessions" ? [l.minSessions, l.maxSessions] : field === "targetAmountDash" ? [l.minAmountDash, l.maxAmountDash] : [l.minDenoms, l.maxDenoms];

export function CoinJoinTab({ network }: { network: NetworkInfo }) {
  const settings = useCoinJoinSettings();
  const limits = useCoinJoinLimits();
  const t = useT();
  if (!settings.data || !limits.data)
    return (
      <SettingsCard title={t("settings.coinjoin.title")} testId="settings-coinjoin-loading">
        <Hint>{pendingText(settings.isError ? settings : limits)}</Hint>
      </SettingsCard>
    );
  return (
    <>
      <HeldCoinsCard network={network} />
      <CoinJoinForm current={settings.data} limits={limits.data} />
    </>
  );
}

/** Held CoinJoin coins recovery card on Settings ▸ CoinJoin for the active wallet. */
function HeldCoinsCard({ network }: { network: NetworkInfo }) {
  const walletId = useUi((s) => s.walletId);
  const wallets = useWallets();
  const wallet = wallets.data?.find((w) => w.walletId === walletId) ?? wallets.data?.[0];
  if (!wallet || wallet.watchOnly) return null;
  return <HeldCoinsWalletCard key={wallet.walletId} walletId={wallet.walletId} network={network} />;
}

function HeldCoinsWalletCard({ walletId, network }: { walletId: string; network: NetworkInfo }) {
  useT();
  const b = useBackend();
  const { status } = useCoinJoinView(walletId, network);
  const flow = returnToCoreFor(b, walletId);
  useModel(flow);
  const plain = useCoinJoinAmount(network);
  const masked = useMaskedAmount(network);
  const shownAmount = (duffs: number) => masked ?? plain(duffs);
  const held = status?.balances.heldFromMixing ?? 0;
  if (status?.unavailable?.kind === "watchOnly") return null;
  if (!(held > 0 || flow.open || flow.running || flow.step === "done")) return null;
  return (
    <SettingsCard title={RETURN_COPY.settingsTitle} testId="settings-coinjoin-return">
      {held > 0 && (
        <p className="field-hint settings-hint" data-testid="settings-coinjoin-held-note">
          {RETURN_COPY.cardHeld(shownAmount(held))}
        </p>
      )}
      <div className="card-actions">
        <DashButton variant="tintedBlue" data-testid="settings-coinjoin-return-open" onClick={() => flow.begin()}>
          {RETURN_COPY.open}
        </DashButton>
      </div>
      <ReturnToCoreSheet flow={flow} network={network} />
    </SettingsCard>
  );
}

function CoinJoinForm({ current, limits }: { current: CoinJoinSettings; limits: CoinJoinLimits }) {
  const t = useT();
  const save = useSaveCoinJoinSettings();
  const id = useId();
  const FIELDS = fields();
  /** The fields as typed; the rest show the saved values. */
  const [edits, setEdits] = useState<Partial<SettingsForm>>({});
  const [wrong, setWrong] = useState<FormField | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  /** One write at a time: a second answer could arrive first (U-04 D36). */
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  /** A box as clicked, until the engine refuses it or the read after the write reaches this form
   * (U-04 D36). That read comes through CoinJoinTab a render after the write resolves (the query
   * notifies on a timeout): clearing on the answer alone flipped the box back for a frame. */
  const [turning, setTurning] = useState(NONE);
  useEffect(() => setTurning(NONE), [current]);
  const shown = { ...current, ...turning };
  const saved = formOf(current);
  const form = { ...saved, ...edits };
  /** What Save writes: Parallel sessions is not saved while multi-session is off (D11). */
  const effective = current.multiSession ? form : { ...form, maxSessions: saved.maxSessions };
  const checked = checkSettings(effective, current, limits);
  /** Cancel: text that differs from the saved values. Save: such text that would change a value,
   * or that it would refuse (so it can say why); "04" for 4 is no change. */
  const edited = FIELDS.some(({ field }) => effective[field] !== saved[field]);
  const changed = edited && ("field" in checked || FIELDS.some(({ field }) => checked.ok[field] !== current[field]));

  /** Resolves to whether the engine took `next`; a refusal shows its message. */
  const write = async (next: CoinJoinSettings) => {
    setSaving(true);
    setProblem(null);
    setDone(null);
    try {
      await save(next);
      return true;
    } catch (e) {
      setProblem(settingsFailureText(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if ("field" in checked) {
      setWrong(checked.field);
      setDone(null);
      return setProblem(checked.text);
    }
    void write(checked.ok).then((ok) => {
      if (!ok) return;
      setEdits({});
      setDone(CoinJoinText.saved);
    });
  };

  const restore = () =>
    void write(limits.defaults).then((ok) => {
      if (!ok) return;
      setEdits({});
      setWrong(null);
      setDone(CoinJoinText.saved);
    });

  const box = (testId: string, label: string, hint: string, on: boolean, patch: (on: boolean) => Partial<CoinJoinSettings>) => (
    <div className="coinjoin-setting">
      <label className="checkbox-row">
        <input
          type="checkbox"
          data-testid={testId}
          checked={on}
          disabled={saving}
          aria-describedby={`${id}-${testId}`}
          onChange={(e) => {
            const p = patch(e.target.checked);
            setTurning(p);
            void write({ ...current, ...p }).then((ok) => {
              if (!ok) return setTurning(NONE);
              if (p.multiSession !== false) return;
              // Parallel sessions went off with it: what was typed there is dropped.
              setEdits(({ maxSessions: _, ...rest }) => rest);
              setWrong((w) => (w === "maxSessions" ? null : w));
            });
          }}
        />
        {label}
      </label>
      <Hint id={`${id}-${testId}`}>{hint}</Hint>
    </div>
  );

  return (
    <>
      <SettingsCard title={t("settings.coinjoin.title")} testId="settings-coinjoin">
        {box("settings-coinjoin-enabled", CoinJoinText.enableFeatures, CoinJoinText.enableFeaturesTip, shown.enabled, (enabled) => ({ enabled }))}
        {box("settings-coinjoin-multisession", CoinJoinText.multiSession, CoinJoinText.multiSessionTip, shown.multiSession, (multiSession) => ({ multiSession }))}
        <Hint>{CoinJoinText.persists}</Hint>
      </SettingsCard>
      <SettingsCard title={t("settings.coinjoin.mixing")} testId="settings-coinjoin-mixing">
        <form className="coinjoin-settings-form" noValidate onSubmit={submit}>
          {FIELDS.map(({ field, label, hint }) => {
            // Parallel sessions is off without multi-session, and shows the saved value.
            const off = field === "maxSessions" && !shown.multiSession;
            const text = off ? saved.maxSessions : form[field];
            const typed = (value: string) => {
              setEdits((d) => ({ ...d, [field]: value }));
              setWrong(null);
              setProblem(null);
              setDone(null);
            };
            const input = (
              <div className="form-field">
                <label htmlFor={`${id}-${field}`}>{label}</label>
                <input
                  id={`${id}-${field}`}
                  data-testid={`settings-coinjoin-${field}`}
                  inputMode="numeric"
                  autoComplete="off"
                  value={off ? saved.maxSessions : form[field]}
                  disabled={off}
                  aria-invalid={wrong === field ? true : undefined}
                  aria-describedby={hint ? `${id}-${field}-hint` : undefined}
                  onChange={(e) => typed(e.target.value)}
                />
                {hint && <Hint id={`${id}-${field}-hint`}>{hint}</Hint>}
              </div>
            );
            // A phone steps the small numbers and picks the large ones from a list.
            const [min, max] = range(field, limits);
            return field in PRESETS ? (
              <ChoiceOnPhone
                key={field}
                title={label}
                choices={presets(field, Number(text), [min, max]).map((n) => ({ value: n, label: n.toLocaleString(), testId: `settings-coinjoin-${field}-${n}` }))}
                current={Number(text)}
                onPick={(n) => typed(String(n))}
                note={hint ?? (field === "denomsGoal" ? CoinJoinText.inputsPerDenominationTip : undefined)}
                testId={`settings-coinjoin-${field}-row`}
              >
                {input}
              </ChoiceOnPhone>
            ) : (
              <StepperOnPhone key={field} title={label} note={hint} value={Number(text)} min={min} max={max} onChange={(n) => typed(String(n))} disabled={off} testId={`settings-coinjoin-${field}-row`}>
                {input}
              </StepperOnPhone>
            );
          })}
          <Problem text={problem} testId="settings-coinjoin-problem" />
          <Done text={done} testId="settings-coinjoin-done" />
          <div className="card-actions">
            <DashButton type="submit" variant="tintedBlue" data-testid="settings-coinjoin-save" disabled={!changed || saving}>
              {t("common.save")}
            </DashButton>
            {edited && (
              <DashButton
                variant="tintedGray"
                data-testid="settings-coinjoin-revert"
                onClick={() => {
                  setEdits({});
                  setWrong(null);
                  setProblem(null);
                }}
              >
                {t("common.cancel")}
              </DashButton>
            )}
          </div>
        </form>
        <DashButton variant="tintedGray" data-testid="settings-coinjoin-restore" disabled={saving} onClick={() => setRestoring(true)}>
          {CoinJoinText.restoreDefaults}
        </DashButton>
      </SettingsCard>
      {restoring && (
        <QuestionSheet
          title={CoinJoinText.restoreTitle}
          text={CoinJoinText.restoreMessage}
          confirm={t("settings.coinjoin.restore")}
          testId="settings-coinjoin-restore-sheet"
          confirmTestId="settings-coinjoin-restore-confirm"
          onConfirm={restore}
          onClose={() => setRestoring(false)}
        />
      )}
    </>
  );
}
