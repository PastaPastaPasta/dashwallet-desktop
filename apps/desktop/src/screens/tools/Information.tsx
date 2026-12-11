// Tools ▸ Information (QT-143, QT-144, QT-040): dash-qt's Information tab over `nodeInfo`, read
// again on every sync status change (D4); the warning banner shows the most severe warning. The
// DashPay card is DP6-03's.

import { useState } from "react";
import { useBackend } from "../../api/queries";
import { useLaunch } from "../../app/App";
import { device } from "../../app/device";
import { useCompact } from "../../app/layout";
import { DetailRow } from "../../components/detail";
import { LoadingState } from "../../components/history";
import { useT } from "../../i18n";
import { useModel } from "../../onboarding/model";
import { informationSections, InformationModel } from "../../tools/information";
import { NotYet, Outcome, ToolCard, useReloadOnSync } from "./common";
import { DashPayInfoCard } from "./DashPayInfo";

export function InformationTab() {
  const t = useT();
  const b = useBackend();
  const launch = useLaunch();
  const [model] = useState(() => new InformationModel(b));
  useModel(model);
  useReloadOnSync(() => void model.load());
  // A phone shows what the wallet knows, in its own words: no row that only says why it is empty.
  const compact = useCompact();
  if (model.error && !model.info) return <Outcome ok={false} text={model.error} testId="information-error" />;
  if (!model.info) return <LoadingState testId="information-loading" text={t("tools.information.loading")} />;
  return (
    <div className="tool-stack" data-testid="tools-information">
      {model.banner && (
        <p className="tool-banner" role="status" data-testid="information-banner">
          {model.banner}
        </p>
      )}
      {informationSections(launch, model.info)
        .map((section) => ({ ...section, rows: section.rows.filter((r) => (!r.path || device.info.capabilities.fileManager) && !(compact && r.missing)) }))
        .filter((section) => section.rows.length > 0)
        .map((section) => (
          <ToolCard key={section.id} title={section.title} testId={`information-${section.id}`}>
            <dl className="detail-list">
              {section.rows.map((r) => (
                <DetailRow key={r.title} label={r.title}>
                  <span className="tool-value">{r.ltr ? <bdi dir="ltr">{r.value}</bdi> : compact && r.phoneValue ? r.phoneValue : r.value}</span>
                  {r.note && <span className="field-hint tool-note">{r.note}</span>}
                </DetailRow>
              ))}
            </dl>
          </ToolCard>
        ))}
      <DashPayInfoCard />
      <NotYet title={t("tools.information.networkTraffic")} testId="information-traffic-not-yet">
        {t("tools.information.networkTrafficSoon")}
      </NotYet>
    </div>
  );
}
