import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), "utf8");
const OVERVIEW = read("./Overview.tsx");
const STYLESHEET = read("../styles/app.css");

const CARDS = [
  "RestoredBanner",
  "RestoredStatePanel",
  "UpgradeNoticeBanner",
  "HistoryGapNotice",
  "ShieldedClosedNotice",
  "UpgradeReplayNotice",
  "ProtocolAdvisoryBanner",
  "HomeInvitationCard",
  "DroppedNoticeBanner",
  "UnfinishedTransfersCard",
  "ExportStagingBanner",
  "RatesConsentCard",
  "BackupReminder",
  "CoinJoinCard",
];

function declarations(selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  return [...STYLESHEET.matchAll(new RegExp(`(?:^|}|\\*/)\\s*${escaped}\\s*\\{([^}]*)\\}`, "g"))].flatMap((m) =>
    m[1].split(";").map((d) => d.trim()).filter(Boolean),
  );
}

describe("Home's notices", () => {
  const page = OVERVIEW.slice(OVERVIEW.indexOf('<main className="page page-overview"'));
  const history = page.indexOf('data-testid="history-header"');
  const tray = page.slice(page.indexOf('<div className="home-notices"'), page.indexOf("</main>"));

  it("all follow the history, in the one notice area", () => {
    expect(history).toBeGreaterThan(0);
    for (const card of CARDS) {
      expect(page.slice(0, history)).not.toContain(`<${card} `);
      expect(page.slice(0, history)).not.toContain(`<${card}>`);
      expect(tray).toMatch(new RegExp(`<${card}[ />]`));
    }
  });

  it("sit below the scrolling history, so they stay in view and never cover it", () => {
    expect(page.indexOf('<div className="home-scroll"')).toBeLessThan(history);
    expect(declarations(".page-overview")).toEqual(expect.arrayContaining(["display: flex", "flex-direction: column", "overflow: clip"]));
    expect(declarations(".home-scroll")).toEqual(expect.arrayContaining(["flex: 1", "min-height: 0", "overflow-y: auto"]));
    expect(declarations(".home-notices:not(:empty)")).toEqual(expect.arrayContaining(["flex: none", "max-block-size: 60%", "overflow-y: auto"]));
  });
});
