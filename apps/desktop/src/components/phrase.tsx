// The recovery phrase on screen (IOS-003) and typed (IOS-007, U-02 D7, D18), with the BIP39
// passphrase and the wallet choice of the flows that take one.

import { useId, useRef, useState } from "react";
import { retryProtection, type Protection } from "../app/ui";
import type { WalletChoice } from "../onboarding/model";
import type { PhraseEntry } from "../onboarding/phraseEntry";
import { PhraseText } from "../onboarding/phraseEntry";
import { completeWord, partialWord } from "../onboarding/words";
import { t as tNow, useT } from "../i18n";
import { DashButton, EyeIcon } from "./basics";
import { WalletName } from "./walletName";

export const ProtectionText = {
  get preparing() {
    return tNow("components.phrase.preparing");
  },
  get failed() {
    return tNow("components.phrase.failed");
  },
  get failedKeys() {
    return tNow("components.phrase.failedKeys");
  },
};

/** What a view that shows or takes a recovery phrase shows until the window is kept out of
 * screen captures (U-02 D27): "Preparing…", or why it is not, with Try again; Cancel where the
 * view has one. Never the secret. */
export function ProtectionPending({
  protection,
  onCancel,
  failedText,
}: {
  protection: Protection;
  onCancel?: (() => void) | null;
  failedText?: string;
}) {
  const t = useT();
  // Cancel either way: a protection that never answers must not trap Add Wallet.
  const cancel = onCancel && (
    <DashButton variant="tintedGray" data-testid="protection-cancel" onClick={onCancel}>
      {t("common.cancel")}
    </DashButton>
  );
  if (protection !== "failed") {
    return (
      <>
        <p className="sheet-text" role="status" data-testid="protection-pending">
          {t("components.phrase.preparing")}
        </p>
        {cancel && <div className="sheet-actions">{cancel}</div>}
      </>
    );
  }
  return (
    <div role="alert" data-testid="protection-failed">
      <p className="form-problem">{failedText ?? t("components.phrase.failed")}</p>
      <div className="sheet-actions">
        {cancel}
        <DashButton variant="filledBlue" data-autofocus data-testid="protection-retry" onClick={retryProtection}>
          {t("components.phrase.tryAgain")}
        </DashButton>
      </div>
    </div>
  );
}

/** A warning shown alongside the phrase on platforms that cannot exclude the window from screen
 * captures (Linux). The phrase is still displayed so the user can write it down. */
export function CaptureUnavailableNotice() {
  const t = useT();
  return (
    <p className="form-problem" role="note" data-testid="protection-unavailable">
      {t("components.phrase.unavailable")}
    </p>
  );
}

export const noCopy = (e: React.ClipboardEvent) => e.preventDefault();

/** The words, numbered, in columns. */
export function PhraseGrid({ words, testId }: { words: string[]; testId: string }) {
  const t = useT();
  return (
    <ol className="phrase-grid" data-testid={testId} translate="no" onCopy={noCopy} onCut={noCopy}>
      {words.map((word, i) => (
        <li key={i} className="phrase-cell">
          <span className="phrase-index" aria-hidden="true">
            {t("components.phrase.index", { count: i + 1 })}
          </span>
          <span className="phrase-word">{word}</span>
        </li>
      ))}
    </ol>
  );
}

export function PhraseCopy({ words }: { words: string[] }) {
  const t = useT();
  const warning = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<"idle" | "confirm" | "writing" | "copied" | "failed">("idle");
  const cancel = () => {
    setState("idle");
    trigger.current?.focus();
  };
  const copy = async () => {
    setState("writing");
    trigger.current?.focus();
    try {
      await navigator.clipboard.writeText(words.join(" "));
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return (
    <div
      className="onboarding-actions"
      onKeyDown={(event) => {
        if (state !== "confirm" || event.key !== "Escape") return;
        event.stopPropagation();
        cancel();
      }}
    >
      <DashButton
        ref={trigger}
        variant="tintedGray"
        data-testid="phrase-copy"
        aria-expanded={state === "confirm"}
        aria-disabled={state === "writing"}
        onClick={() => state !== "writing" && setState(state === "confirm" ? "idle" : "confirm")}
      >
        {t("components.phrase.copy")}
      </DashButton>
      {state === "confirm" && (
        <>
          <p className="sheet-warning" id={warning}>{t("components.phrase.copyWarning")}</p>
          <div className="sheet-actions">
            <DashButton variant="tintedGray" autoFocus aria-describedby={warning} onClick={cancel}>
              {t("common.cancel")}
            </DashButton>
            <DashButton variant="filledBlue" data-testid="phrase-copy-confirm" aria-describedby={warning} onClick={copy}>
              {t("components.phrase.copyAnyway")}
            </DashButton>
          </div>
        </>
      )}
      {state === "copied" && <p className="form-ok" role="status">{t("components.phrase.copied")}</p>}
      {state === "failed" && <p className="form-problem" role="alert">{t("components.copy.failed")}</p>}
    </div>
  );
}

/** A textarea for a recovery phrase with the engine's verdict, the word suggestions (click, or
 * Tab for the first) and the Dash Core-only note. The text lives in the caller (`text`). */
export function PhraseInput({
  testId,
  entry,
  text,
  onChange,
  coreConfirm,
}: {
  testId: string;
  entry: PhraseEntry;
  text: string;
  onChange: (text: string) => void;
  /** Asks the user to say a phrase that passes only Dash Core's weak checksum came from Dash Core. */
  coreConfirm?: { checked: boolean; onChange: (on: boolean) => void };
}) {
  const t = useT();
  const id = useId();
  const [blurred, setBlurred] = useState(false);
  const typing = partialWord(text) !== "" && !blurred;
  const problem = entry.shownProblem(typing);
  const complete = (word: string) => onChange(completeWord(text, word));
  return (
    <div className="phrase-input">
      <div className="form-field">
        <label htmlFor={id}>{t("components.phrase.label")}</label>
        <textarea
          id={id}
          className="phrase-textarea"
          data-testid={`${testId}-input`}
          data-autofocus
          rows={4}
          value={text}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          translate="no"
          aria-invalid={problem ? true : undefined}
          aria-describedby={`${id}-state`}
          onChange={(e) => {
            setBlurred(false);
            onChange(e.target.value);
          }}
          onBlur={() => setBlurred(true)}
          onKeyDown={(e) => {
            if (e.key === "Tab" && !e.shiftKey && entry.suggestions.length > 0) {
              e.preventDefault();
              complete(entry.suggestions[0]);
            }
          }}
        />
      </div>
      {entry.suggestions.length > 0 && (
        <div className="phrase-suggestions" role="group" aria-label={t("components.phrase.suggestions")}>
          {entry.suggestions.map((word) => (
            <button key={word} type="button" className="phrase-suggestion" data-testid={`${testId}-suggestion`} onClick={() => complete(word)}>
              {word}
            </button>
          ))}
        </div>
      )}
      <div id={`${id}-state`} aria-live="polite">
        {problem ? (
          <p className="form-problem" data-testid={`${testId}-problem`}>
            {problem}
          </p>
        ) : entry.valid && entry.coreOnly ? (
          <p id={`${id}-core-only`} className="sheet-warning" data-testid={`${testId}-core-only`}>
            {PhraseText.coreOnly}
          </p>
        ) : entry.valid ? (
          <p className="form-ok" data-testid={`${testId}-valid`}>
            {t("components.phrase.valid")}
          </p>
        ) : null}
      </div>
      {coreConfirm && entry.valid && entry.coreOnly && (
        <label className="check-row">
          <input
            type="checkbox"
            data-testid={`${testId}-core-confirm`}
            aria-describedby={`${id}-core-only`}
            checked={coreConfirm.checked}
            onChange={(e) => coreConfirm.onChange(e.target.checked)}
          />
          {PhraseText.coreConfirm}
        </label>
      )}
    </div>
  );
}

/** The BIP39 passphrase ("25th word") of a restored phrase; optional. `revealable` adds a show/hide
 * toggle, hidden again whenever the field mounts. */
export function Bip39Field({
  testId,
  value,
  onChange,
  autoFocus = false,
  hint,
  revealable = false,
}: {
  testId: string;
  value: string;
  onChange: (text: string) => void;
  autoFocus?: boolean;
  hint?: string;
  revealable?: boolean;
}) {
  const t = useT();
  const id = useId();
  const [shown, setShown] = useState(false);
  const visible = revealable && shown;
  const input = (
    <input
      id={id}
      type={visible ? "text" : "password"}
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      data-testid={testId}
      data-autofocus={autoFocus || undefined}
      value={value}
      aria-describedby={hint ? `${id}-hint` : undefined}
      onChange={(e) => onChange(e.target.value)}
    />
  );
  return (
    <div className="form-field">
      <label htmlFor={id}>{t("components.phrase.bip39")}</label>
      {revealable ? (
        <div className="field-reveal">
          {input}
          <button
            type="button"
            className="toolbar-button field-reveal-button"
            data-testid={`${testId}-reveal`}
            aria-controls={id}
            aria-pressed={shown}
            aria-label={t("components.phrase.showBip39")}
            title={t(shown ? "components.phrase.hideBip39" : "components.phrase.showBip39")}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShown(!shown)}
          >
            <EyeIcon hidden={!shown} />
          </button>
        </div>
      ) : (
        input
      )}
      {hint && (
        <span id={`${id}-hint`} className="form-hint">
          {hint}
        </span>
      )}
    </div>
  );
}

/** Which wallet a flow is for, when several qualify. */
export function WalletChoiceList({ wallets, testId, onChoose }: { wallets: WalletChoice[]; testId: string; onChoose: (walletId: string) => void }) {
  const t = useT();
  return (
    <div className="choice-list" role="group" aria-label={t("components.phrase.wallets")}>
      {wallets.map((w) => (
        <button key={w.walletId} type="button" className="choice-row" data-testid={testId} onClick={() => onChoose(w.walletId)}>
          <WalletName name={w.name} />
        </button>
      ))}
    </div>
  );
}
