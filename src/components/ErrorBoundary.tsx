import React, { Component, ErrorInfo, ReactNode } from "react";

interface Props {
  children?: ReactNode;
  fallback?: ReactNode;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
    };
  }

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error("[APEX ERROR BOUNDARY] Uncaught error:", error, errorInfo);
    this.setState({ error, errorInfo });
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleResetCache = () => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {}
    window.location.href = "/";
  };

  public render() {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <div className="min-h-screen bg-[#050810] text-zinc-100 flex items-center justify-center p-4 font-mono select-none">
          <div className="max-w-md w-full p-6 rounded-2xl bg-zinc-900/90 border border-rose-500/30 shadow-2xl space-y-4">
            <div className="flex items-center gap-2.5 text-rose-400">
              <span className="w-3 h-3 rounded-full bg-rose-500 animate-pulse" />
              <h2 className="text-sm font-bold uppercase tracking-wider">Apex UI Diagnostic Recovery</h2>
            </div>

            <p className="text-xs text-zinc-400 leading-relaxed font-sans">
              The application encountered an unexpected runtime exception during rendering. The auto-recovery safeguard prevented an unhandled crash.
            </p>

            {this.state.error && (
              <div className="p-3 rounded-xl bg-black/60 border border-zinc-800 text-[11px] text-rose-300 font-mono break-all max-h-36 overflow-y-auto">
                {this.state.error.message || String(this.state.error)}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2 pt-2">
              <button
                type="button"
                onClick={this.handleReload}
                className="px-4 py-2.5 rounded-xl bg-cyan-950/70 hover:bg-cyan-900/80 border border-cyan-500/50 text-cyan-300 hover:text-white font-bold text-xs transition-all cursor-pointer text-center"
              >
                Reload App
              </button>
              <button
                type="button"
                onClick={this.handleResetCache}
                className="px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-300 hover:text-white font-bold text-xs transition-all cursor-pointer text-center"
              >
                Clear Cache & Restart
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;
