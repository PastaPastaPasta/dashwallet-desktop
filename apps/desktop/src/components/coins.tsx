// The coin table and the selection's summary (U-03 D7, U-05 D19): Pay's coin control and
// Tools ▸ Coin Selection render these, over the same `txid:vout` selection. Coin Selection adds
// dash-qt's columns, sortable headers, the tree by address and a cell of row actions.

import { useId, type ReactNode } from "react";
import { DataList, type DataColumn } from "./DataList";
import type { CoinSelectionSummary, Utxo } from "../api/generated/types";
import type { Display } from "../format/display";
import { shortAddress } from "../format/tx";
import { t as tNow, useT } from "../i18n";
import { notSelectable, outpointKey } from "../screens/pay/model";
import { coinLabel, columnTitle, type CoinColumn, type CoinGroup, type CoinSort } from "../tools/coins";
import { AmountText } from "./basics";

/** Coin Selection's view of the table. */
export interface CoinTableDetail {
  sort: CoinSort;
  onSort: (column: CoinColumn) => void;
  /** Tree mode: the coins under one row per address. */
  groups: CoinGroup[] | null;
  onToggleGroup: (g: CoinGroup) => void;
  actions: (u: Utxo) => ReactNode;
}

interface Props {
  coins: Utxo[];
  /** The display settings (U-04 D4): the unit and its name. */
  shown: Display;
  selected: ReadonlySet<string>;
  onToggle: (key: string, on: boolean) => void;
  detail?: CoinTableDetail;
}

function status(u: Utxo): string {
  return notSelectable(u) ?? (u.coinjoinRounds !== null ? tNow("components.coins.mixingRounds", { count: u.coinjoinRounds }) : u.isChange ? tNow("components.coins.change") : "");
}

const coinDate = (u: Utxo) => (u.timestamp === null ? "—" : new Date(u.timestamp * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }));

function CoinCheck({ u, shown, selected, onToggle }: { u: Utxo; shown: Display; selected: ReadonlySet<string>; onToggle: (key: string, on: boolean) => void }) {
  const t = useT();
  const heldId = useId();
  const key = outpointKey(u.outpoint);
  const why = notSelectable(u);
  const on = selected.has(key);
  const held = u.pendingUnproven ? t("components.coins.pendingUnproven.text") : null;
  return (
    <>
      <input
        type="checkbox"
        aria-label={t("components.coins.use", { amount: shown.compact(u.amount), unit: shown.name, party: u.label || shortAddress(u.address) })}
        checked={on}
        disabled={why !== null && !on}
        aria-describedby={held ? heldId : undefined}
        onChange={(e) => onToggle(key, e.target.checked)}
      />
      {held && (
        <span id={heldId} hidden>
          {held}
        </span>
      )}
    </>
  );
}

function GroupCheck({ g, selected, detail }: { g: CoinGroup; selected: ReadonlySet<string>; detail: CoinTableDetail }) {
  const t = useT();
  const selectable = g.coins.filter((u) => notSelectable(u) === null);
  const all = selectable.length > 0 && selectable.every((u) => selected.has(outpointKey(u.outpoint)));
  return (
    <input
      type="checkbox"
      aria-label={t("components.coins.useAll", { address: shortAddress(g.address) })}
      checked={all}
      disabled={selectable.length === 0}
      onChange={() => detail.onToggleGroup(g)}
    />
  );
}

function GroupRow({ g, shown, selected, detail }: { g: CoinGroup; shown: Display; selected: ReadonlySet<string>; detail: CoinTableDetail }) {
  const t = useT();
  return (
    <tr key={g.address} className="coin-group" data-testid={`coin-group-${g.address}`}>
      <td>
        <GroupCheck g={g} selected={selected} detail={detail} />
      </td>
      <td className="num">
        <bdi dir="ltr">{shown.compact(g.total)}</bdi>
      </td>
      <td>{g.label}</td>
      <td className="mono" title={g.address}>
        {shortAddress(g.address)}
      </td>
      <td colSpan={5}>{t("components.coins.count", { count: g.coins.length })}</td>
    </tr>
  );
}

/** A phone's header over one address's coins: its own checkbox, the address and the total. */
function GroupHeader({ g, shown, selected, detail }: { g: CoinGroup; shown: Display; selected: ReadonlySet<string>; detail: CoinTableDetail }) {
  const t = useT();
  return (
    <div className="coin-group-header" data-testid={`coin-group-${g.address}`}>
      <span className="data-list-lead">
        <GroupCheck g={g} selected={selected} detail={detail} />
      </span>
      <span className="coin-group-name">
        {g.label} <bdi className="mono">{shortAddress(g.address)}</bdi>
      </span>
      <span className="coin-group-total">
        <bdi dir="ltr">{shown.compact(g.total)}</bdi> · {t("components.coins.count", { count: g.coins.length })}
      </span>
    </div>
  );
}

export function CoinTable({ coins, shown, selected, onToggle, detail }: Props) {
  const t = useT();
  const unit = shown.name;
  const amount = (u: Utxo) => <bdi dir="ltr">{shown.compact(u.amount)}</bdi>;
  const heldText = (u: Utxo) => (u.pendingUnproven ? t("components.coins.pendingUnproven.text") : undefined);
  const check: DataColumn<Utxo> = {
    id: "select",
    header: t("components.coins.select"),
    headerHidden: true,
    cell: (u) => <CoinCheck u={u} shown={shown} selected={selected} onToggle={onToggle} />,
    phone: "lead",
  };
  const conf: DataColumn<Utxo> = { id: "confirmations", header: t("tools.coins.columns.confirmations"), numeric: true, cell: (u) => u.confirmations, sortable: true };
  const statusColumn: DataColumn<Utxo> = { id: "status", header: t("components.coins.status"), cell: status, cellProps: (u) => ({ title: heldText(u) }), phone: "subtitle" };
  const columns: DataColumn<Utxo>[] = detail
    ? [
        check,
        { id: "amount", header: `${columnTitle("amount")} (${unit})`, label: columnTitle("amount"), numeric: true, cell: amount, phone: "title", sortable: true },
        { id: "label", header: columnTitle("label"), cell: coinLabel, phone: "subtitle", sortable: true },
        { id: "address", header: columnTitle("address"), className: "mono", cellProps: (u) => ({ title: u.address }), cell: (u) => shortAddress(u.address), sortable: true },
        { id: "rounds", header: columnTitle("rounds"), numeric: true, cell: (u) => u.coinjoinRounds ?? "—", sortable: true },
        { id: "date", header: columnTitle("date"), cell: coinDate, phone: "trailingSub", sortable: true },
        conf,
        statusColumn,
        { id: "actions", header: t("tools.coins.columns.actions"), headerHidden: true, className: "coin-actions", cell: (u) => detail.actions(u), phone: "none" },
      ]
    : [
        check,
        { id: "amount", header: t("components.coins.amount", { unit }), label: t("tools.coins.columns.amount"), numeric: true, cell: amount, phone: "title" },
        {
          id: "party",
          header: t("components.coins.party"),
          className: (u) => (u.label ? undefined : "verbatim"),
          cellProps: (u) => ({ title: u.address }),
          cell: (u) => u.label || shortAddress(u.address),
          phone: "subtitle",
        },
        { ...conf, sortable: false },
        statusColumn,
      ];
  return (
    <DataList
      testId="coin-table"
      className={detail ? "coin-table coin-table-detail" : "coin-table"}
      caption={t("components.coins.caption")}
      rows={coins}
      columns={columns}
      rowKey={(u) => outpointKey(u.outpoint)}
      rowTestId={(u) => `coin-${u.outpoint.txid.slice(0, 8)}-${u.outpoint.vout}`}
      rowProps={detail?.groups ? () => ({ className: "coin-child" }) : undefined}
      detailTitle={(u) => (
        <>
          {amount(u)} {unit}
        </>
      )}
      detailActions={detail && ((u) => <div className="coin-actions">{detail.actions(u)}</div>)}
      sort={detail && { column: detail.sort.column, ascending: detail.sort.ascending, onSort: (c) => detail.onSort(c as CoinColumn), testIdPrefix: "coin-sort-" }}
      groups={detail?.groups?.map((g) => ({
        key: g.address,
        row: <GroupRow key={g.address} g={g} shown={shown} selected={selected} detail={detail} />,
        header: <GroupHeader g={g} shown={shown} selected={selected} detail={detail} />,
        rows: g.coins,
      }))}
    />
  );
}

/** dash-qt's coin control summary; estimates carry "≈". */
export function CoinSummary({ summary: s, shown }: { summary: CoinSelectionSummary; shown: Display }) {
  const t = useT();
  const amount = (duffs: number) => <AmountText text={shown.full(duffs)} unitName={shown.name} glyph={false} />;
  return (
    <dl className="coin-summary" data-testid="coin-summary" aria-live="polite">
      <div>
        <dt>{t("components.coins.quantity")}</dt>
        <dd>{s.quantity}</dd>
      </div>
      <div>
        <dt>{t("tools.coins.columns.amount")}</dt>
        <dd>{amount(s.amount)}</dd>
      </div>
      <div>
        <dt>{t("components.coins.fee")}</dt>
        <dd>≈ {amount(s.fee)}</dd>
      </div>
      <div>
        <dt>{t("components.coins.afterFee")}</dt>
        <dd>≈ {amount(s.afterFee)}</dd>
      </div>
      <div>
        <dt>{t("components.coins.bytes")}</dt>
        <dd>≈ {s.bytes}</dd>
      </div>
      <div>
        <dt>{t("components.coins.summaryChange")}</dt>
        <dd>≈ {amount(s.change)}</dd>
      </div>
    </dl>
  );
}
