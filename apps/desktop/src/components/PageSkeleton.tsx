// A page's frame while its chunk loads (app/lazyScreens.ts): a title and a card of rows in the
// page's own column, so a tab never shows an empty screen, on a slow phone either. It is not a
// `main`: the shell's focus landing waits for the real page.

import "./page-skeleton.css";

const ROWS = [0, 1, 2, 3, 4];

export function PageSkeleton() {
  return (
    <div className="page page-skeleton" data-testid="page-skeleton" aria-busy="true">
      <div className="page-column">
        <span className="page-skeleton-title" />
        <div className="page-skeleton-card card-l1">
          {ROWS.map((i) => (
            <span key={i} className="page-skeleton-row">
              <span className="page-skeleton-dot" />
              <span className="page-skeleton-line" />
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
