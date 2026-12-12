// Pay ▸ From Shielded: a send from the Shielded balance to the address in Pay to. A Shielded address
// takes a Shielded send, with an optional memo; a Dash address takes an unshield to it, with no memo.
// The form quotes the send as typed for its fee. Review opens the flow's confirm step
// (ShieldedSheet.tsx), which quotes it again and runs it under the quote's grant, as Transfer's moves.

import { useEffect, useRef, useState } from "react";
import type { NetworkInfo } from "../../api/generated/types";
import { CREDITS_PER_DUFF, creditsToDuffs } from "../../api/pending";
import { platformHoldText } from "../../api/platformHold";
import { shieldedDuffs, shieldedHold, useBackend, useShieldedEstimate, useShieldedQuote, useShieldedStatus } from "../../api/queries";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { SHIELDED_COPY as C, shieldedErrorText, shieldedFor, type ShieldedRequest } from "../../shielded/flow";
import { sendMax, sendMaxLine } from "../../shielded/sendMax";
import { shieldedSpendsOff } from "../../shielded/spends";
import { shieldedWait } from "../../shielded/syncing";
import { shieldedPayWhy, useFormats } from "../ShieldedSheet";
import { FormField } from "./form";
import { fieldAmount } from "../../format/display";

const MEMO_BYTES = 36;

export const memoTooLong = (memo: string): boolean => new TextEncoder().encode(memo.trim()).length > MEMO_BYTES;

/** Where Pay to sends: a Shielded address or a Dash (Core) one. */
export type ShieldedPayTo = { address: string; route: "shielded" | "core" };

export type ShieldedPayRequest = Extract<ShieldedRequest, { kind: "send" | "out" }>;

/** The request for `to`: a Shielded send for a Shielded address, an unshield for a Dash one. */
export function shieldedPayRequest(to: ShieldedPayTo, credits: string, memo: string | null): ShieldedPayRequest {
  return to.route === "shielded" ? { kind: "send", to: to.address, credits, memo } : { kind: "out", credits, to: to.address };
}

/** A send from Shielded in Pay's address form: its quote while the fields are settled, what holds
 * Review back, Max, and Review. `active`: From is Shielded; `blocked`: why that row cannot pay. */
export function useShieldedPay({
  walletId, network, active, to, text, duffs, settled, memo, blocked, setAmount,
}: {
  walletId: string;
  network: NetworkInfo;
  active: boolean;
  to: ShieldedPayTo | null;
  /** The amount as typed: a change drops what Max left. */
  text: string;
  duffs: number | null | undefined;
  settled: boolean;
  memo: string;
  blocked: string | null;
  setAmount: (text: string) => void;
}) {
  const t = useT();
  const b = useBackend();
  const flow = shieldedFor(b, walletId);
  useModel(flow);
  const status = useShieldedStatus(walletId, active).data ?? null;
  const estimating = useShieldedEstimate(walletId) !== null;
  const fmt = useFormats(network);
  const spendsOff = shieldedSpendsOff(status);
  // As the old link said it: spends off, then the sync, a move running or unseen, an empty balance; the row's reason last.
  const why = !active ? null : spendsOff ? blocked : ((status ? shieldedPayWhy(flow, status, estimating) : null) ?? blocked);
  const memoText = to?.route === "shielded" ? memo.trim() : "";
  const longMemo = memoTooLong(memoText);
  const credits = active && to !== null && settled && typeof duffs === "number" && duffs > 0 ? String(BigInt(duffs) * CREDITS_PER_DUFF) : null;
  const request = credits !== null && to !== null && why === null ? shieldedPayRequest(to, credits, null) : null;
  const quote = useShieldedQuote(walletId, request);
  const q = request && quote.data?.kind === "spend" ? quote.data.quote : null;
  const errorText = (e: unknown) => platformHoldText(e, false) ?? shieldedErrorText(e, fmt.credits, fmt.duffs, "send", shieldedWait(status), false, spendsOff);
  const problem = !active ? null : (why ?? (longMemo ? t("pay.shielded.memoTooLong") : request && quote.isError ? errorText(quote.error) : null));

  const target = useRef(to);
  target.current = to;
  const [line] = useState(() =>
    sendMaxLine((c) => {
      const dest = target.current!;
      return dest.route === "shielded" ? b.shieldedSendQuote(walletId, dest.address, c) : b.unshieldQuote(walletId, c, dest.address);
    }),
  );
  useModel(line);
  useEffect(() => () => line.dispose(), [line]);
  useEffect(() => line.set(null), [line, to?.address, text]);
  const available = shieldedDuffs(status);
  const hold = shieldedHold(status);

  return {
    flow,
    status,
    problem,
    incomplete: active && credits === null && why === null,
    ready: active && q !== null && !quote.isFetching && problem === null,
    // What leaves Shielded on top of the amount, so the amount and fee add up to the total. An unshield's
    // Core payout fee comes out of the amount: Review says what the recipient gets, about.
    fee: q ? creditsToDuffs(q.feeCredits) : null,
    total: q ? creditsToDuffs(q.totalCredits) : null,
    held: hold ? C.held(fmt.duffs(hold.duffs), hold.count) : null,
    maxError: line.state.kind === "refused" ? errorText(line.state.error) : null,
    max: {
      run: () => {
        if (available) void sendMax(line, available).then((d) => d !== null && setAmount(fieldAmount(fmt.shown, d)));
      },
      disabled: why !== null || to === null || !available || line.maxing || flow.running,
      busy: line.maxing,
      why,
    },
    review: () => {
      if (to !== null && credits !== null && q !== null && problem === null) flow.pay(shieldedPayRequest(to, credits, memoText || null));
    },
  };
}

/** The memo of a send to a Shielded address; a Dash address takes none. */
export function ShieldedMemo({ memo, onChange }: { memo: string; onChange: (memo: string) => void }) {
  const t = useT();
  return (
    <FormField label={t("pay.shielded.memo")} hint={t("pay.shielded.memoHint")} error={memoTooLong(memo) ? t("pay.shielded.memoTooLong") : null}>
      {(p) => <input {...p} data-testid="pay-shielded-memo" value={memo} autoComplete="off" onChange={(e) => onChange(e.target.value)} />}
    </FormField>
  );
}
