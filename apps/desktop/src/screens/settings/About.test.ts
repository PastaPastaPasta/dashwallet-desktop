// Settings ▸ About's links: the warning under Report a problem, and a failed open's link to copy.

import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ProjectLinkName } from "../../api/generated/types";
import { CopyValue } from "../../components/detail";
import { HANDLERS } from "../../fixture/handlers";
import { t } from "../../i18n";
import { failedLinkUrl, fullBuild, LinkOpener, ProjectLinksView, releaseVersion, versionWithCommit } from "./About";

const render = (failed: { url: string | null } | null) => renderToStaticMarkup(createElement(ProjectLinksView, { failed, onOpen: () => {} }));

describe("About's links", () => {
  it("warns under Report a problem that reports are public", () => {
    const html = render(null);
    const issues = html.indexOf('data-testid="settings-link-issues"');
    const hint = html.indexOf('data-testid="settings-link-issues-hint"');
    expect(issues).toBeGreaterThan(-1);
    expect(hint).toBeGreaterThan(issues);
    expect(hint).toBeLessThan(html.indexOf('data-testid="settings-link-sourceCode"'));
    expect(html).toContain(t("settings.about.links.issuesHint"));
    expect(html).not.toContain('data-testid="settings-link-failed"');
  });

  it.each([
    ["issues", "https://github.com/PastaPastaPasta/dashwallet-desktop/issues"],
    ["sourceCode", "https://github.com/PastaPastaPasta/dashwallet-desktop"],
    ["website", "https://www.dash.org"],
  ] as [ProjectLinkName, string][])("gives the %s link to copy when the browser doesn't open", (link, url) => {
    const world = { linkOpenFails: true };
    let error: unknown = null;
    try {
      (HANDLERS.open_project_link as (args: { link: ProjectLinkName }, ctx: { world: typeof world }) => null)({ link }, { world });
    } catch (e) {
      error = e;
    }
    expect(failedLinkUrl(error)).toBe(url);
    const html = render({ url });
    expect(html).toContain("The browser couldn&#x27;t be opened. Copy the link instead: ");
    expect(html).toContain(`<span>${url}</span>`);
    expect(html).toContain(`aria-label="${t("receive.dash.copyLink")}"`);
  });

  it("tells screen readers about the warning on Report a problem", () => {
    const html = render(null);
    const id = /id="([^"]+)"[^>]*data-testid="settings-link-issues-hint"/.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toMatch(new RegExp(`aria-describedby="${id}"[^>]*data-testid="settings-link-issues"|data-testid="settings-link-issues"[^>]*aria-describedby="${id}"`));
  });

  it("shows only the latest click's failure", async () => {
    const answers: ((ok: boolean) => void)[] = [];
    const opener = new LinkOpener({
      openProjectLink: () =>
        new Promise<null>((resolve, reject) =>
          answers.push((ok) => (ok ? resolve(null) : reject({ code: "app.browser_open", message: "", data: { kind: "link", url: "https://www.dash.org" } }))),
        ),
    });
    const first = opener.open("website");
    const second = opener.open("sourceCode");
    answers[1](true);
    await second;
    answers[0](false);
    await first;
    expect(opener.failed).toBeNull();
    const third = opener.open("website");
    answers[2](false);
    await third;
    expect(opener.failed).toEqual({ url: "https://www.dash.org" });
  });

  it("falls back to the generic line for a failure without a link", () => {
    expect(failedLinkUrl(new Error("x"))).toBeNull();
    expect(render({ url: null })).toContain(t("onboarding.error.generic"));
  });

  it("isolates paths and user agent left to right in CopyValue, About and General (#774)", () => {
    const html = renderToStaticMarkup(createElement(CopyValue, { value: "/home/user/.local/share/dashwallet", action: "Copy data directory", mono: true, ltr: true } as never));
    expect(html).toContain('<bdi dir="ltr">/home/user/.local/share/dashwallet</bdi>');
    const aboutSrc = readFileSync(new URL("./About.tsx", import.meta.url), "utf8");
    expect(aboutSrc).toMatch(/settings-about-agent[\s\S]*?<bdi dir="ltr">\{node\.data\.userAgent\}<\/bdi>/);
    expect(aboutSrc).toMatch(/settings-about-data-dir[\s\S]*?<CopyValue[^>]*\bltr\b/);
    expect(aboutSrc).toMatch(/settings-about-backups[\s\S]*?<CopyValue[^>]*\bltr\b/);
    const generalSrc = readFileSync(new URL("./General.tsx", import.meta.url), "utf8");
    expect(generalSrc).toMatch(/settings-data-dir[\s\S]*?<CopyValue[^>]*\bltr\b/);
  });
});

describe("the release a phone's About names", () => {
  it.each([
    ["0.1.0-dev.57.g1a2b3c4", "0.1.0"],
    ["1.0.0", "1.0.0"],
    ["1.0.0-rc.2", "1.0.0-rc.2"],
    ["1.0.0-rc.2-dev.3.gabcdef0", "1.0.0-rc.2"],
    ["v1.2.3+abc", "1.2.3"],
    ["fixture", "fixture"],
  ])("%s → %s", (build, shown) => expect(releaseVersion(build)).toBe(shown));

  it("names the commit beside the release: the stamped one, else the renderer's", () => {
    expect(versionWithCommit("0.1.0-dev.57.g1a2b3c4", "")).toBe("0.1.0 · 1a2b3c4");
    expect(versionWithCommit("1.0.0-dev", "9f8e7d6c5")).toBe("1.0.0 · 9f8e7d6c5");
    expect(versionWithCommit("1.0.0", "")).toBe("1.0.0");
    expect(fullBuild("1.0.0-dev", "9f8e7d6c5")).toBe("1.0.0-dev (9f8e7d6c5)");
    expect(fullBuild("0.1.0-dev.57.g1a2b3c4", "9f8e7d6c5")).toBe("0.1.0-dev.57.g1a2b3c4");
  });
});
