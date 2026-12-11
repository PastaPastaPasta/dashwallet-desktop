// Settings ▸ About (QT-018, QT-153, IOS-107): the versions, the network and where its data is, and
// updates (PK-03), and the license (UX-SPEC §4.18).
// Help ▸ About keeps U-01's small sheet. Command-line options (D22) are not shown yet. Report a
// problem composes redacted diagnostics (app/supportReport.ts) to share or copy, beside the link to
// where problems are reported.

import { device } from "../../app/device";
import { useId, useState } from "react";
import type { ProjectLinkName } from "../../api/generated/types";
import { isAppError, type Backend } from "../../api/backend";
import { Model, useModel } from "../../onboarding/model";
import { useBackend, useBackupDirectory, useNodeInfo, useSyncStatus } from "../../api/queries";
import { useCompact } from "../../app/layout";
import { supportReport } from "../../app/supportReport";
import { DashButton } from "../../components/basics";
import { CopiedLabel } from "../../components/copy";
import { copyWithToast } from "../../components/toast";
import { useLaunch } from "../../app/App";
import { CopyValue, DetailRow } from "../../components/detail";
import { useT } from "../../i18n";
import { NotYetRow, pendingText, SettingsCard } from "./parts";
import { UpdatesCard } from "./Updates";
import { Sheet } from "../../components/sheet";
import { CompactOnly, RegularOnly } from "../../components/adaptive";
import { usePushedPane } from "../../components/PushedPane";
import { networkName } from "../../network/choice";

/** The sentence with its `{url}` as selectable text and a copy button, wherever a translation puts it. */
export function FailedLink({ url }: { url: string }) {
  const t = useT();
  return <>{t.rich("settings.about.links.failed", { url: <CopyValue value={url} action={t("receive.dash.copyLink")} /> })}</>;
}

/** The URL a failed `open_project_link` names; null for a failure without one. */
export const failedLinkUrl = (e: unknown) => (isAppError(e) && e.data?.kind === "link" ? e.data.url : null);

/** The links, the warning under the issue tracker, and a failed open's link to copy. */
export function ProjectLinksView({ failed, onOpen }: { failed: { url: string | null } | null; onOpen: (link: ProjectLinkName) => void }) {
  const t = useT();
  const hintId = useId();
  return (
    <SettingsCard title={t("settings.about.links.title")} testId="settings-about-links">
      <div className="settings-row">
        <DashButton variant="plainBlue" data-testid="settings-link-issues" aria-describedby={`${hintId}-issues`} onClick={() => onOpen("issues")}>
          {t("settings.about.links.issueTracker")}
        </DashButton>
        <p id={`${hintId}-issues`} className="field-hint settings-hint" data-testid="settings-link-issues-hint">
          {t("settings.about.links.issuesHint")}
        </p>
      </div>
      <div className="settings-row">
        <DashButton variant="plainBlue" data-testid="settings-link-sourceCode" onClick={() => onOpen("sourceCode")}>
          {t("settings.about.links.sourceCode")}
        </DashButton>
      </div>
      <div className="settings-row">
        <DashButton variant="plainBlue" data-testid="settings-link-website" onClick={() => onOpen("website")}>
          {t("settings.about.links.website")}
        </DashButton>
      </div>
      {failed && (
        <p className="form-problem" role="alert" data-testid="settings-link-failed">
          {failed.url === null ? t("onboarding.error.generic") : <FailedLink url={failed.url} />}
        </p>
      )}
    </SettingsCard>
  );
}

/** Opens a project page; only the latest click's failure shows, so an earlier click that fails
 * late can't bring back its alert after a later one worked. */
export class LinkOpener extends Model {
  failed: { url: string | null } | null = null;
  #latest = 0;

  constructor(private readonly api: Pick<Backend, "openProjectLink">) {
    super();
  }

  async open(link: ProjectLinkName) {
    const request = ++this.#latest;
    this.failed = null;
    this.changed();
    try {
      await this.api.openProjectLink(link);
    } catch (e) {
      if (request !== this.#latest) return;
      this.failed = { url: failedLinkUrl(e) };
      this.changed();
    }
  }

  /** Forgets a failure shown (a phone's list it was tapped in has closed). */
  clear() {
    if (this.failed === null) return;
    this.failed = null;
    this.changed();
  }
}

/** Support and the project's pages, opened in the browser by Rust (the renderer has no opener). */
function ProjectLinksCard() {
  const backend = useBackend();
  const [opener] = useState(() => new LinkOpener(backend));
  useModel(opener);
  return <ProjectLinksView failed={opener.failed} onOpen={(link) => void opener.open(link)} />;
}

export function SupportSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const backend = useBackend();
  const launch = useLaunch();
  const node = useNodeInfo();
  const sync = useSyncStatus().raw;
  const compact = useCompact();
  const [kind, setKind] = useState<"issue" | "feature">("issue");
  const [copied, setCopied] = useState(false);
  const report = supportReport({
    kind,
    appVersion: launch.buildVersion,
    engineVersion: launch.engineVersion,
    network: launch.network.dirName,
    os: device.info.os,
    mobile: device.info.mobile,
    layout: compact ? "compact" : "regular",
    language: t.language.tag,
    userAgent: node.data?.userAgent ?? null,
    sync: sync ?? null,
  });
  const copy = async () => setCopied(await copyWithToast(report));
  // A phone hands it to the share sheet; with none (or a computer), it is copied.
  const send = async () => {
    if (!(await device.share({ title: t("settings.about.support.title"), text: report }))) await copy();
  };
  return (
    <Sheet title={t("settings.about.support.title")} width="small" testId="contact-support" onClose={onClose}>
      <p className="sheet-text">{t("settings.about.support.intro")}</p>
      <label className="form-field">
        {t("settings.about.support.type")}
        <select value={kind} onChange={(e) => setKind(e.target.value as "issue" | "feature")}>
          <option value="issue">{t("settings.about.support.issue")}</option>
          <option value="feature">{t("settings.about.support.feature")}</option>
        </select>
      </label>
      <pre className="license-text" data-testid="contact-support-diagnostics">{report}</pre>
      <div className="sheet-actions">
        {device.info.capabilities.share ? (
          <DashButton variant="filledBlue" onClick={() => void send()} data-testid="contact-support-share">
            {t("settings.about.support.share")}
          </DashButton>
        ) : (
          <DashButton variant="filledBlue" onClick={() => void copy()} data-testid="contact-support-copy">
            {copied ? <CopiedLabel /> : t("settings.about.support.copy")}
          </DashButton>
        )}
      </div>
      <DashButton variant="plainBlue" onClick={() => void backend.openProjectLink("issues")} data-testid="contact-support-issues">
        {t("settings.about.support.issues")}
      </DashButton>
    </Sheet>
  );
}

/** A phone's licenses: a page pushed over About, in the app's own type (no nested scroll box). */
function Licenses({ onBack }: { onBack: () => void }) {
  const t = useT();
  const pane = usePushedPane<HTMLElement>(true, t("settings.about.license.open"), onBack);
  return (
    <section ref={pane.ref} className={`licenses-page${pane.className}`} data-testid="settings-licenses" aria-label={t("settings.about.license.open")}>
      <p className="licenses-intro">{t("settings.about.license.intro")}</p>
      <div className="licenses-text" data-testid="settings-about-license-text">
        {t("settings.about.license.text")
          .split("\n\n")
          .map((para, i) => (
            <p key={i}>{para}</p>
          ))}
      </div>
      <p className="licenses-intro">{t("settings.about.license.thirdParty")}</p>
    </section>
  );
}

export function AboutTab() {
  const t = useT();
  const launch = useLaunch();
  const node = useNodeInfo();
  const backups = useBackupDirectory();
  const [support, setSupport] = useState(false);
  const [licenses, setLicenses] = useState(false);
  return (
    <>
      <SettingsCard title={t("settings.about.title")} testId="settings-about">
        <dl className="detail-list settings-details">
          <DetailRow label={t("settings.about.version")} testId="settings-about-version">
            <bdi dir="ltr">{launch.buildVersion}</bdi>
          </DetailRow>
          {/* A phone names the network as people do, and leaves the engine's details to the report. */}
          <RegularOnly>
            <DetailRow label={t("settings.about.engine")} testId="settings-about-engine">
              <bdi dir="ltr">{launch.engineVersion}</bdi>
            </DetailRow>
            <DetailRow label={t("settings.about.network")} testId="settings-about-network">
              {launch.network.dirName}
            </DetailRow>
            <DetailRow label={t("settings.about.userAgent")} testId="settings-about-agent">
              {node.data ? <bdi dir="ltr">{node.data.userAgent}</bdi> : pendingText(node)}
            </DetailRow>
          </RegularOnly>
          <CompactOnly>
            <DetailRow label={t("settings.about.network")} testId="settings-about-network">
              {launch.network.kind === "devnet" ? launch.network.dirName : networkName(launch.network.kind)}
            </DetailRow>
          </CompactOnly>
          {device.info.capabilities.fileManager && (
            <>
              <DetailRow label={t("settings.about.dataDir")} testId="settings-about-data-dir">
                {node.data ? <CopyValue value={node.data.dataDir} action={t("settings.about.copyDataDir")} mono ltr /> : pendingText(node)}
              </DetailRow>
              <DetailRow label={t("settings.about.backups")} testId="settings-about-backups">
                {backups.data ? <CopyValue value={backups.data} action={t("settings.about.copyBackups")} mono ltr /> : pendingText(backups)}
              </DetailRow>
            </>
          )}
        </dl>
      </SettingsCard>
      <RegularOnly>
        <SettingsCard title={t("settings.about.license.title")} testId="settings-about-license">
          <p className="field-hint">{t("settings.about.license.intro")}</p>
          <pre className="license-text" tabIndex={0} data-testid="settings-about-license-text">
            {t("settings.about.license.text")}
          </pre>
          <p className="field-hint">{t("settings.about.license.thirdParty")}</p>
        </SettingsCard>
      </RegularOnly>
      {device.info.capabilities.selfUpdate && <UpdatesCard />}
      <SettingsCard title={t("settings.about.more")} testId="settings-about-more">
        <RegularOnly>
          <NotYetRow testId="settings-command-line" title={t("settings.about.commandLine")} why={t("settings.about.commandLineWhy")} />
        </RegularOnly>
        <div className="card-actions">
          <DashButton variant="tintedBlue" data-testid="settings-contact-support" onClick={() => setSupport(true)}>
            {t("settings.about.support.open")}
          </DashButton>
          <CompactOnly>
            <DashButton variant="tintedBlue" data-testid="settings-about-licenses" onClick={() => setLicenses(true)}>
              {t("settings.about.license.open")}
            </DashButton>
          </CompactOnly>
        </div>
      </SettingsCard>
      {licenses && (
        <CompactOnly>
          <Licenses onBack={() => setLicenses(false)} />
        </CompactOnly>
      )}
      <ProjectLinksCard />
      {support && <SupportSheet onClose={() => setSupport(false)} />}
    </>
  );
}
