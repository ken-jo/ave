import type { ReportedProblem } from "../../../shared/error-report.js";
import { ReportProblemButton } from "./ReportProblem.js";
import { Component, type ReactNode, type ErrorInfo } from "react";
import { Button } from "../../../components/ui/button.js";
import { t } from "../../../i18n/runtime.js";

interface Props {
  children: ReactNode;
  /** Headline shown when the boundary triggers. */
  fallback?: string;
  /** Log the boundary scope with errors so multiple regions can be distinguished without rebuilding the tree. */
  boundaryName?: string;
  /** Optional inline mode — when true, renders a compact one-line fallback suitable for embedding inside a larger UI (badges,
   * status bars). Default is the full centered card. */
  compact?: boolean;
  /** Test id on the fallback, for a region whose own markup is gone once it fails. */
  fallbackTestId?: string;

  onReset?: (error: Error | undefined) => void;
}
interface State { hasError: boolean; error: Error | undefined; viewStack?: string }

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: undefined };
  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    const scope = this.props.boundaryName ?? "<root>";
    console.error(`[ave] render error in boundary='${scope}':`, error, info);
    this.setState({ viewStack: info.componentStack ?? undefined });
  }
  private handleRetry = () => {
    const capturedError = this.state.error;
    try {
      this.props.onReset?.(capturedError);
    } catch (err) {
      // Caller's onReset throwing must not stick the boundary in error
      // state. Log + continue to setState so children get re-rendered. If
      // the children still throw, the boundary catches again — no infinite
      // loop because React's getDerivedStateFromError fires once per
      // render cycle, not in a tight retry loop.
      console.error(`[ave] onReset hook threw in boundary='${this.props.boundaryName ?? "<root>"}':`, err);
    }
    this.setState({ hasError: false, error: undefined });
  };
  render() {
    if (this.state.hasError) {
      const problem: ReportedProblem = { kind: "display", error: this.state.error, viewStack: this.state.viewStack };
      const showRetry = typeof this.props.onReset === "function";
      if (this.props.compact) {
        return (
          <div className="flex items-center gap-2 px-3 py-1 text-micro text-muted-foreground border-b border-warning bg-warning/(--opacity-subtle)" data-testid={this.props.fallbackTestId}>
            <span>{this.props.fallback ?? t("errorBoundary.compactFallback")}</span>
            {showRetry && (
              <Button variant="link" size="sm" className="text-micro h-auto p-0" onClick={this.handleRetry}>{t("errorBoundary.retryButton")}</Button>
            )}
            <Button variant="link" size="sm" className="text-micro h-auto p-0" onClick={() => window.location.reload()}>{t("errorBoundary.reloadButton")}</Button>
            <ReportProblemButton problem={problem} variant="link" className="text-micro h-auto p-0" />
          </div>
        );
      }
      return (
        <div className="flex flex-col items-center justify-center h-full gap-4 p-8 text-center" data-testid={this.props.fallbackTestId}>
          <p className="text-body-sm text-muted-foreground">{this.props.fallback ?? t("errorBoundary.fullFallback")}</p>
          <div className="flex items-center gap-3">
            {showRetry && (
              <Button variant="link" size="sm" className="text-micro h-auto p-0" onClick={this.handleRetry}>{t("errorBoundary.retryButton")}</Button>
            )}
            <Button variant="link" size="sm" className="text-micro h-auto p-0" onClick={() => window.location.reload()}>{t("errorBoundary.reloadButton")}</Button>
            <ReportProblemButton problem={problem} variant="link" className="text-micro h-auto p-0" />
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
