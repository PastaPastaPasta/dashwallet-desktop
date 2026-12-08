// React error boundaries for the root app, individual screens, sheets and popovers so a
// render-time exception shows a recoverable error state instead of blanking the whole window.

import { Component, useId, type ErrorInfo, type ReactNode } from "react";
import { useThemeAttribute } from "../app/theme";
import { useLanguageAttributes, useT } from "../i18n";
import { bootAgain } from "../network/switch";
import { DashButton, DashLogo } from "./basics";
import { CopyDashButton } from "./copy";
import { Sheet } from "./sheet";

const MAX_STACK_LINES = 12;

export interface ErrorFallbackProps {
  error: unknown;
  componentStack: string | null;
  reset: () => void;
}

export interface ErrorBoundaryProps {
  /** Diagnostic label for the bounded region (for example `app`, `screen:activity`, `sheet:txDetail`). */
  scope: string;
  /** Changing any entry resets a caught error so navigation, wallet switches or reopening a sheet recover automatically. */
  resetKeys?: readonly unknown[];
  fallback: (props: ErrorFallbackProps) => ReactNode;
  onError?: (error: unknown, info: ErrorInfo) => void;
  children: ReactNode;
}

interface BoundaryState {
  caught: { error: unknown; componentStack: string | null } | null;
}

/** Logs render errors through the renderer's console channel without exposing arbitrary state objects. */
export function reportRenderError(scope: string, error: unknown, info?: { componentStack?: string | null }) {
  const details = formatErrorDetails(scope, error, info?.componentStack ?? null);
  console.error(`[dashpay] render error (${scope})\n${details}`);
}

/** Plain-text diagnostic summary suitable for copying into a bug report. */
export function formatErrorDetails(scope: string, error: unknown, componentStack?: string | null): string {
  const summary =
    error instanceof Error
      ? `${error.name || "Error"}: ${error.message || "(no message)"}`
      : typeof error === "string" && error.trim() !== ""
        ? error
        : "Unknown render error";
  const parts = [`Scope: ${scope}`, `Error: ${summary}`];
  if (error instanceof Error && error.stack) {
    const stack = error.stack
      .split("\n")
      .slice(0, MAX_STACK_LINES)
      .join("\n")
      .trim();
    if (stack) parts.push("", stack);
  }
  const comp = componentStack?.trim();
  if (comp) {
    const lines = comp
      .split("\n")
      .slice(0, MAX_STACK_LINES)
      .join("\n")
      .trim();
    if (lines) parts.push("", "Component stack:", lines);
  }
  return parts.join("\n");
}

/** Whether two `resetKeys` arrays differ in length or at any position (compared with `Object.is`). */
export function resetKeysChanged(prev?: readonly unknown[], next?: readonly unknown[]): boolean {
  if (prev === next) return false;
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, BoundaryState> {
  state: BoundaryState = { caught: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { caught: { error, componentStack: null } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    if (this.props.onError) this.props.onError(error, info);
    else reportRenderError(this.props.scope, error, info);
    const componentStack = info.componentStack ?? null;
    if (componentStack !== null) {
      this.setState((prev) => (prev.caught ? { caught: { ...prev.caught, componentStack } } : prev));
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.caught !== null && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState({ caught: null });
    }
  }

  reset = () => {
    this.setState({ caught: null });
  };

  render() {
    if (this.state.caught === null) return this.props.children;
    return this.props.fallback({
      error: this.state.caught.error,
      componentStack: this.state.caught.componentStack,
      reset: this.reset,
    });
  }
}

function ErrorDetails({ details, testId }: { details: string; testId: string }) {
  const tr = useT();
  return (
    <details className="error-boundary-details" data-testid={testId}>
      <summary className="error-boundary-summary">{tr("app.errorBoundary.details")}</summary>
      <pre className="error-boundary-pre mono" dir="ltr" tabIndex={0}>
        {details}
      </pre>
    </details>
  );
}

/** Page-level error state: replaces only the broken screen so the toolbar (including Lock), sidebar and status bar keep working. */
export function ScreenErrorFallback({
  scope,
  error,
  componentStack,
  onReload,
  onGoHome,
}: {
  scope: string;
  error: unknown;
  componentStack: string | null;
  onReload: () => void;
  onGoHome?: () => void;
}) {
  const tr = useT();
  const titleId = useId();
  const details = formatErrorDetails(scope, error, componentStack);
  return (
    <main className="page" data-testid="screen-error">
      <div className="page-column">
        <section className="error-boundary-card" role="alert" aria-labelledby={titleId}>
          <h1 id={titleId} className="error-boundary-title" tabIndex={-1}>
            {tr("app.errorBoundary.screenTitle")}
          </h1>
          <p className="error-boundary-message">{tr("app.errorBoundary.screenMessage")}</p>
          <div className="error-boundary-actions">
            <DashButton variant="filledBlue" data-testid="screen-error-reload" onClick={onReload}>
              {tr("app.errorBoundary.reloadScreen")}
            </DashButton>
            {onGoHome && (
              <DashButton variant="tintedGray" data-testid="screen-error-home" onClick={onGoHome}>
                {tr("app.errorBoundary.goHome")}
              </DashButton>
            )}
            <CopyDashButton variant="tintedGray" data-testid="screen-error-copy" text={details}>
              {tr("app.errorBoundary.copyDetails")}
            </CopyDashButton>
          </div>
          <ErrorDetails details={details} testId="screen-error-details" />
        </section>
      </div>
    </main>
  );
}

/** Sheet-level error state: keeps the shell underneath intact and lets the user retry or close the broken modal. */
export function SheetErrorFallback({
  scope,
  error,
  componentStack,
  onReload,
  onClose,
}: {
  scope: string;
  error: unknown;
  componentStack: string | null;
  onReload: () => void;
  onClose: (() => void) | null;
}) {
  const tr = useT();
  const details = formatErrorDetails(scope, error, componentStack);
  const close = onClose ?? (() => undefined);
  return (
    <Sheet title={tr("app.errorBoundary.sheetTitle")} width="small" testId="sheet-error" closable={onClose !== null} onClose={close}>
      <div className="error-boundary-sheet" role="alert">
        <p className="error-boundary-message">{tr("app.errorBoundary.sheetMessage")}</p>
        <div className="error-boundary-actions">
          <DashButton variant="filledBlue" data-testid="sheet-error-reload" onClick={onReload}>
            {tr("app.errorBoundary.tryAgain")}
          </DashButton>
          {onClose && (
            <DashButton variant="tintedGray" data-testid="sheet-error-close" onClick={onClose}>
              {tr("app.errorBoundary.close")}
            </DashButton>
          )}
          <CopyDashButton variant="tintedGray" data-testid="sheet-error-copy" text={details}>
            {tr("app.errorBoundary.copyDetails")}
          </CopyDashButton>
        </div>
        <ErrorDetails details={details} testId="sheet-error-details" />
      </div>
    </Sheet>
  );
}

/** Convenience wrapper around modal sheets and overlays. */
export function SheetErrorBoundary({
  scope,
  resetKeys,
  onReload,
  onClose,
  children,
}: {
  scope: string;
  resetKeys?: readonly unknown[];
  onReload?: () => void;
  onClose: (() => void) | null;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      scope={scope}
      resetKeys={resetKeys}
      fallback={({ error, componentStack, reset }) => (
        <SheetErrorFallback
          scope={scope}
          error={error}
          componentStack={componentStack}
          onReload={() => {
            onReload?.();
            reset();
          }}
          onClose={
            onClose
              ? () => {
                  reset();
                  onClose();
                }
              : null
          }
        />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

/** Compact inline error state for popovers (for example the toolbar notifications popover). */
export function InlineErrorFallback({
  scope,
  error,
  componentStack,
  onReload,
  onClose,
}: {
  scope: string;
  error: unknown;
  componentStack: string | null;
  onReload: () => void;
  onClose?: () => void;
}) {
  const tr = useT();
  const details = formatErrorDetails(scope, error, componentStack);
  return (
    <div className="error-boundary-inline" role="alert" data-testid="inline-error">
      <p className="error-boundary-title">{tr("app.errorBoundary.sheetTitle")}</p>
      <p className="error-boundary-message">{tr("app.errorBoundary.sheetMessage")}</p>
      <div className="error-boundary-actions">
        <DashButton variant="filledBlue" size="small" data-testid="inline-error-reload" onClick={onReload}>
          {tr("app.errorBoundary.tryAgain")}
        </DashButton>
        {onClose && (
          <DashButton variant="tintedGray" size="small" data-testid="inline-error-close" onClick={onClose}>
            {tr("app.errorBoundary.close")}
          </DashButton>
        )}
        <CopyDashButton variant="tintedGray" size="small" data-testid="inline-error-copy" text={details}>
          {tr("app.errorBoundary.copyDetails")}
        </CopyDashButton>
      </div>
    </div>
  );
}

/** Full-window root fallback: catches errors outside individual screens or sheets. */
export function RootErrorFallback({
  scope,
  error,
  componentStack,
  onRetry,
  onReloadWindow = () => void bootAgain().catch(() => location.reload()),
}: {
  scope: string;
  error: unknown;
  componentStack: string | null;
  onRetry: () => void;
  onReloadWindow?: () => void;
}) {
  useThemeAttribute();
  useLanguageAttributes();
  const tr = useT();
  const titleId = useId();
  const details = formatErrorDetails(scope, error, componentStack);
  return (
    <main className="splash error-boundary-root" data-testid="app-error">
      <DashLogo className="splash-logo" />
      <section className="error-boundary-card" role="alert" aria-labelledby={titleId}>
        <h1 id={titleId} className="error-boundary-title">
          {tr("app.errorBoundary.rootTitle")}
        </h1>
        <p className="error-boundary-message">{tr("app.errorBoundary.rootMessage")}</p>
        <div className="error-boundary-actions">
          <DashButton variant="filledBlue" data-testid="app-error-reload-window" onClick={onReloadWindow}>
            {tr("app.errorBoundary.reloadWindow")}
          </DashButton>
          <DashButton variant="tintedGray" data-testid="app-error-retry" onClick={onRetry}>
            {tr("app.errorBoundary.tryAgain")}
          </DashButton>
          <CopyDashButton variant="tintedGray" data-testid="app-error-copy" text={details}>
            {tr("app.errorBoundary.copyDetails")}
          </CopyDashButton>
        </div>
        <ErrorDetails details={details} testId="app-error-details" />
      </section>
    </main>
  );
}
