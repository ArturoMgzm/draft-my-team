import { tierOfPoints } from "@/lib/random-battle";

export const TIER_STYLE: Record<string, string> = {
  S: "bg-[#ff7f7f] text-black",
  A: "bg-[#ffbf7f] text-black",
  B: "bg-[#ffdf7f] text-black",
  C: "bg-[#ffff7f] text-black",
  D: "bg-[#bfff7f] text-black",
};

export function TierBadge({ points, className = "" }: { points?: number; className?: string }) {
  const tier = tierOfPoints(points);
  if (!tier) return null;
  return (
    <span
      className={`inline-flex h-5 min-w-5 items-center justify-center rounded px-1 text-[11px] font-black ${TIER_STYLE[tier]} ${className}`}
      title={`${tier} tier · ${points} pt${points === 1 ? "" : "s"}`}
    >
      {tier}
    </span>
  );
}
