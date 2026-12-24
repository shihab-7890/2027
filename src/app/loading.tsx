import { Loader2 } from "lucide-react";

export default function Loading() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[#090d12] text-zinc-300">
      <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
      <p className="text-sm font-medium">Loading Finage Desk Co-Pilot…</p>
    </div>
  );
}
