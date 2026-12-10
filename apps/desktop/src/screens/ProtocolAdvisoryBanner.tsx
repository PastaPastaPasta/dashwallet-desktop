import { useState } from "react";
import type { NetworkInfo } from "../api/generated/types";
import { useBackend, useProtocolCompatibility } from "../api/queries";
import { DashButton } from "../components/basics";
import { useT } from "../i18n";
import {
  dismissProtocolAdvisory,
  shouldShowProtocolAdvisory,
  useProtocolAdvisoryDismissed,
} from "../protocol/advisory";

function isVisibleIn(el: HTMLElement, bounds: Pick<DOMRect, "top" | "bottom" | "left" | "right">): boolean {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right;
}

export function focusHomeAfterDismiss(doc: Document = document) {
  if (doc.activeElement !== doc.body) return;
  const scroller = doc.querySelector<HTMLElement>('[data-testid="home-scroll"]');
  const bounds = scroller?.getBoundingClientRect() ?? { top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight };
  for (const selector of ['[data-testid="hero-amount"]', '[data-testid="shortcut-receive"]']) {
    const el = doc.querySelector<HTMLElement>(selector);
    if (el && el.tabIndex >= 0 && isVisibleIn(el, bounds)) {
      el.focus({ preventScroll: true });
      return;
    }
  }
  const notices = doc.querySelector<HTMLElement>('[data-testid="home-notices"]');
  const nextNotice = notices?.querySelector<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])');
  if (nextNotice) {
    nextNotice.focus({ preventScroll: true });
    return;
  }
  const historyHeading = doc.querySelector<HTMLElement>('[data-testid="history-header"] h2');
  if (historyHeading && isVisibleIn(historyHeading, bounds)) {
    historyHeading.tabIndex = -1;
    historyHeading.focus({ preventScroll: true });
    return;
  }
  const page = doc.querySelector<HTMLElement>('[data-testid="page-home"]');
  if (!page) return;
  page.tabIndex = -1;
  page.focus({ preventScroll: true });
}

export function ProtocolAdvisoryBanner({ network }: { network: NetworkInfo }) {
  const backend = useBackend();
  const compat = useProtocolCompatibility();
  const dismissed = useProtocolAdvisoryDismissed(network.dirName);
  const tr = useT();
  const [problem, setProblem] = useState(false);
  const [opening, setOpening] = useState(false);

  if (compat.isError || !shouldShowProtocolAdvisory(compat.data, dismissed)) return null;

  return (
    <section
      className="protocol-advisory-banner card-l1"
      data-testid="protocol-advisory-banner"
      aria-label={tr("home.advisory.label")}
    >
      <svg className="protocol-advisory-icon" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.5" />
        <path d="M10 6v5M10 13.5v.5" />
      </svg>
      <div className="protocol-advisory-body" role="status">
        <p className="protocol-advisory-text" data-testid="protocol-advisory-text">
          {tr("home.advisory.text")}
        </p>
        {problem && (
          <p className="field-error" role="alert" data-testid="protocol-advisory-error">
            {tr("home.advisory.openFailed")}
          </p>
        )}
      </div>
      <div className="protocol-advisory-actions">
        <button
          type="button"
          className="protocol-advisory-link"
          data-testid="protocol-advisory-link"
          disabled={opening}
          onClick={() => {
            setProblem(false);
            setOpening(true);
            void backend
              .openReleasesPage()
              .catch(() => setProblem(true))
              .finally(() => setOpening(false));
          }}
        >
          {tr("home.advisory.link")}
        </button>
        <DashButton
          variant="tintedGray"
          size="small"
          data-testid="protocol-advisory-dismiss"
          onClick={() => {
            dismissProtocolAdvisory(network.dirName);
            requestAnimationFrame(() => focusHomeAfterDismiss());
          }}
        >
          {tr("home.advisory.dismiss")}
        </DashButton>
      </div>
    </section>
  );
}
