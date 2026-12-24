"use client";

import { AlertTriangle, RefreshCw } from "lucide-react";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="mx-auto flex min-h-screen max-w-lg flex-col items-center justify-center gap-4 p-6 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-xl border border-rose-500/40 bg-rose-500/10 text-rose-400">
        <AlertTriangle className="h-6 w-6" />
      </div>
      <h1 className="text-lg font-semibold text-zinc-100">Something went wrong</h1>
      <p className="text-sm text-zinc-400">
        {error?.message || "An unexpected client error interrupted the desk interface."}
      </p>
      <button
        type="button"
        onClick={() => reset()}
        className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
      >
        <RefreshCw className="h-4 w-4" />
        Reload Desk
      </button>
    </div>
  );
}
