import { Suspense } from "react";
import { ScoutWorkspace } from "@/components/ScoutWorkspace";

export default function HomePage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-slate-500">Loading workspace...</div>}>
      <ScoutWorkspace />
    </Suspense>
  );
}
