import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Bip39Field } from "./phrase";

const render = (revealable?: boolean) =>
  renderToStaticMarkup(createElement(Bip39Field, { testId: "restore-bip39", value: "25th word", onChange: () => {}, revealable }));

describe("the BIP39 passphrase field", () => {
  it("on restore: starts hidden, with a toggle that names the field it shows", () => {
    const html = render(true);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*data-testid="restore-bip39"/);
    const input = /<input[^>]*id="([^"]+)"[^>]*data-testid="restore-bip39"/.exec(html);
    const toggle = /<button[^>]*data-testid="restore-bip39-reveal"[^>]*>/.exec(html)?.[0] ?? "";
    expect(toggle).toContain('type="button"');
    expect(toggle).toContain('aria-pressed="false"');
    expect(toggle).toContain('aria-label="Show BIP39 passphrase"');
    expect(toggle).toContain('title="Show BIP39 passphrase"');
    expect(toggle).toContain(`aria-controls="${input?.[1]}"`);
    expect(html).toContain('spellCheck="false"');
  });

  it("elsewhere: masked, with no toggle", () => {
    for (const html of [render(false), render()]) {
      expect(html).toMatch(/<input[^>]*type="password"/);
      expect(html).not.toContain("restore-bip39-reveal");
      expect(html).not.toContain("aria-pressed");
    }
  });
});
