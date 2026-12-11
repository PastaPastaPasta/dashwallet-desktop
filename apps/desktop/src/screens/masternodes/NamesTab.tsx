// Masternodes ▸ Username voting (MG-11, UX-SPEC §4.25.4 over MG-07's `contested_names`): the
// contested names with search and sort, the selected one's tally, end time and the wallet's
// voters, and Vote. The vote sheet lives here, so a list that re-reads or re-sorts under it keeps
// it (MG-09 D31). The D-rows are docs/design/MG-11-contested-voting-ui.md's.

import { useState } from "react";
import { errorMessage } from "../../api/backend";
import type { ContestedName, ContestedNames, NetworkInfo, WalletSummary } from "../../api/generated/types";
import { DashButton, Icon } from "../../components/basics";
import { EmptyState, LoadingState } from "../../components/history";
import { CopyIconButton } from "../../components/copy";
import { DetailPane } from "../../components/DetailPane";
import { nodeName, type NodeNames } from "../../governance/model";
import {
  contestChip,
  contestRow,
  endsText,
  isClosed,
  isOwnActiveContest,
  listContests,
  NAME_SORTS,
  nameErrorText,
  NameText,
  shortIdentity,
  tallyView,
  voteBlocked,
  voterLine,
  votesText,
  type NameSort,
} from "../../governance/names";
import { useContestedNames } from "../../governance/queries";
import { useNodeNames } from "../../masternodes/queries";
import { formatLocale, useT } from "../../i18n";
import { numberFormat } from "../../i18n/core";
import { Notice, StatusChip, useNowSecs } from "./common";
import { NameVoteSheet } from "./NameVoteSheet";

/** The tally bar's class for the rows that aren't contenders. */
const TALLY_BAR: Record<string, string> = { lock: "mg-tally-lock", abstain: "mg-tally-abstain" };

export function NamesTab({ wallet, network }: { wallet: WalletSummary; network: NetworkInfo }) {
  const t = useT();
  const names = useContestedNames(wallet.walletId);
  const nodeNames = useNodeNames(wallet.walletId);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<NameSort>("ending");
  const [selected, setSelected] = useState<string | null>(null);
  /** The contest the sheet is open on, with the read it was opened from (D13). */
  const [voteOn, setVoteOn] = useState<{
    contest: ContestedName;
    names: ContestedNames;
  } | null>(null);
  const now = useNowSecs();

  let body;
  if (names.isPending) body = <LoadingState testId="names-loading" text={NameText.loading} />;
  else if (names.isError && !names.data)
    body = (
      <EmptyState
        testId="names-error"
        title={NameText.failed}
        message={nameErrorText(names.error) ?? errorMessage(names.error)}
        action={
          <DashButton variant="filledBlue" size="small" data-testid="names-retry" disabled={names.isFetching} onClick={() => void names.refetch()}>
            {NameText.tryAgain}
          </DashButton>
        }
      />
    );
  else {
    const data = names.data!;
    const listed = listContests(data.contests, search, sort, now);
    const current = listed.find((c) => c.label === selected) ?? listed[0] ?? null;
    body = (
      <>
        {names.isError && (
          <Notice
            tone="warning"
            testId="names-stale"
            action={
              <DashButton variant="tintedGray" size="small" data-testid="names-stale-retry" disabled={names.isFetching} onClick={() => void names.refetch()}>
                {NameText.tryAgain}
              </DashButton>
            }
          >
            <strong>{NameText.stale}</strong> {nameErrorText(names.error) ?? errorMessage(names.error)}
          </Notice>
        )}
        {wallet.watchOnly ? (
          <Notice tone="info" testId="names-notice-watch-only">
            <strong>{NameText.watchOnly}</strong> {NameText.watchOnlyText}
          </Notice>
        ) : (
          data.voters.length === 0 && (
            <Notice tone="info" testId="names-browsing-only">
              <strong>{NameText.browsingOnly}</strong> {NameText.browsingOnlyText}
            </Notice>
          )
        )}
        {data.contests.length === 0 ? (
          <EmptyState testId="names-empty" title={NameText.empty} message={NameText.emptyHelp} />
        ) : (
          <>
            <div className="tx-filter-bar mg-toolbar">
              <label className="search-field" data-testid="names-search">
                <Icon id="searchMagnifyingGlass" size={16} className="search-icon" />
                <input
                  className="verbatim"
                  type="search"
                  value={search}
                  placeholder={NameText.search}
                  aria-label={NameText.search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && search !== "") {
                      e.preventDefault();
                      setSearch("");
                    }
                  }}
                />
              </label>
              <label className="filter-select">
                <span>{t("masternodes.names.sortBy")}</span>
                <select data-testid="names-sort" value={sort} onChange={(e) => setSort(e.target.value as NameSort)}>
                  {NAME_SORTS.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {listed.length === 0 ? (
              <EmptyState testId="names-no-match" title={t("masternodes.names.noMatch", { search: search.trim() })} message={NameText.normalized} />
            ) : (
              <div className="contacts-split">
                <div className="contacts-list">
                  <section className="tx-group card-l1">
                    <ul className="mg-list" data-testid="names-list">
                      {listed.map((c) => (
                        <li key={c.label}>
                          <ContestRowButton contest={c} names={data} now={now} current={c.label === current?.label} onSelect={() => setSelected(c.label)} />
                        </li>
                      ))}
                    </ul>
                  </section>
                </div>
                {current && (
                  <DetailPane chosen={selected === current.label} title={<span className="verbatim">{current.label}</span>} testId="name-detail-sheet" onClose={() => setSelected(null)}>
                    <NamePane
                      contest={current}
                      names={data}
                      nodeNames={nodeNames}
                      watchOnly={wallet.watchOnly}
                      now={now}
                      onVote={() => {
                        setSelected(current.label);
                        setVoteOn({ contest: current, names: data });
                      }}
                    />
                  </DetailPane>
                )}
              </div>
            )}
          </>
        )}
      </>
    );
  }

  return (
    <>
      <p className="mg-muted mg-small mg-names-intro" data-testid="names-intro">
        {NameText.intro}
      </p>
      {body}
      {voteOn && (
        <NameVoteSheet
          contest={voteOn.contest}
          names={voteOn.names}
          wallet={wallet}
          network={network}
          onClose={() => setVoteOn(null)}
          // A failed read throws, so Check again never takes the cached one for a new read (D14).
          reread={() => names.refetch({ throwOnError: true }).then((r) => r.data)}
        />
      )}
    </>
  );
}

function ContestRowButton({ contest, names, now, current, onSelect }: { contest: ContestedName; names: ContestedNames; now: number; current: boolean; onSelect: () => void }) {
  const t = useT();
  const row = contestRow(contest, names.voters, now);
  return (
    <button type="button" className="mg-row mg-row-wide" aria-current={current ? "true" : undefined} data-testid={`name-row-${row.label}`} onClick={onSelect}>
      <span className="mg-row-text">
        <span className="mg-row-title verbatim">{row.label}</span>
        <span className="mg-row-sub">
          {row.sub}
          {row.you && <span>{` · ${row.you}`}</span>}
        </span>
      </span>
      <span className="mg-row-trailing">
        {isOwnActiveContest(contest, now) && <span className="chip chip-neutral">{t("masternodes.names.yourUsername")}</span>}
        {row.chip && <StatusChip chip={row.chip} />}
        <span className="mg-row-meta">{votesText(row.total)}</span>
      </span>
    </button>
  );
}

/** The selected contest (D5–D9): when voting ends, the tally with who leads, the wallet's voters
 * with their present choice and votes left, and Vote. */
export function NamePane({
  contest,
  names,
  nodeNames,
  watchOnly,
  now,
  onVote,
}: {
  contest: ContestedName;
  names: ContestedNames;
  nodeNames: NodeNames;
  watchOnly: boolean;
  now: number;
  onVote: () => void;
}) {
  const t = useT();
  const tally = tallyView(contest);
  const chip = contestChip(contest, now);
  const closed = isClosed(contest, now);
  const blocked = voteBlocked(contest, names, watchOnly, now);
  return (
    <aside className="contacts-pane" aria-label={t("masternodes.names.pane.label")} data-testid="name-pane">
      <section className="mg-pane card-l1">
        <div>
          <h2 className="mg-pane-title verbatim">{contest.label}</h2>
          <div className="chip-row mg-pane-chip">
            {chip && <StatusChip chip={chip} testId="name-pane-chip" />}
            <span className="mg-muted mg-small" data-testid="name-pane-ends">
              {endsText(contest, now)}
            </span>
          </div>
        </div>
        {closed && (
          <Notice tone="info" testId="name-closed">
            {t("masternodes.names.pane.closed")}
          </Notice>
        )}
        <div className="mg-stack">
          <div className="mg-spread mg-small">
            <strong>{t("masternodes.names.pane.votesWeighted")}</strong>
            <span className="mg-muted" data-testid="name-pane-lead">
              {tally.lead}
            </span>
          </div>
          <ul className="mg-tally" data-testid="name-tally">
            {tally.rows.map((r) => (
              <li key={r.key} className="mg-tally-row" data-testid={`name-tally-${r.key}`}>
                <span className="mg-tally-title">
                  {r.identity ? (
                    <span className="copy-value">
                      <span className={r.named ? undefined : "mono"} title={r.identity}>
                        {r.title}
                      </span>
                      <CopyIconButton text={r.identity!} label={t("masternodes.names.pane.copyIdentity", { identity: shortIdentity(r.identity!) })} title={t("masternodes.names.pane.copyIdentityTitle")} size={16} />
                    </span>
                  ) : (
                    r.title
                  )}
                  {r.leading && <span className="chip chip-success">{closed ? t("masternodes.names.pane.mostVotes") : t("masternodes.names.pane.leading")}</span>}
                </span>
                <span className="mg-tally-votes">{numberFormat(formatLocale(undefined)).format(r.votes)}</span>
                <span className="mg-tally-bar" aria-hidden="true">
                  <span className={TALLY_BAR[r.key] ?? "mg-tally-fill"} style={{ width: `${r.pct}%` }} />
                </span>
              </li>
            ))}
          </ul>
          {!contest.contendersComplete && (
            <p className="mg-muted mg-small mg-flush" data-testid="name-partial">
              {NameText.partial}
            </p>
          )}
          <p className="mg-muted mg-small mg-flush">{NameText.counts}</p>
        </div>
        {names.voters.length > 0 && (
          <div>
            <h3 className="mg-section-title">{t("masternodes.names.pane.yourMasternodes")}</h3>
            <ul className="mg-roles mg-roles-votes" data-testid="name-pane-masternodes">
              {names.voters.map((v) => (
                <li key={v.proTxHash} className="mg-roles-pair">
                  <span>
                    {nodeName(v, nodeNames)}
                    {v.weight > 1 && <span className="mg-muted"> {t("masternodes.names.pane.weight", { weight: v.weight })}</span>}
                  </span>
                  <span className="mg-muted">{voterLine(v, contest, names.votesAllowed)}</span>
                </li>
              ))}
            </ul>
            <p className="mg-muted mg-small mg-flush">{NameText.limitNote(names.votesAllowed)}</p>
          </div>
        )}
        <div className="mg-actions">
          <DashButton variant="filledBlue" size="small" data-testid="name-vote" disabled={blocked !== null} title={blocked ?? undefined} onClick={onVote}>
            {t("masternodes.names.vote")}
          </DashButton>
        </div>
        {blocked && (
          <p className="mg-muted mg-small mg-flush" data-testid="name-vote-blocked">
            {blocked}
          </p>
        )}
      </section>
    </aside>
  );
}
