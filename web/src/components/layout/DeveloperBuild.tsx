import { useBuildInfo, watermarkText } from "@/hooks/useBuildInfo"
import { cn } from "@/lib/utils"

const REPEATS = 140

/**
 * A faint diagonal watermark over every page of a developer build. It
 * takes no clicks and is hidden from screen readers.
 */
export function DeveloperWatermark() {
  const { developerBuild, version, deviceMark } = useBuildInfo()
  if (!developerBuild) return null
  const text = watermarkText(version, deviceMark)
  return (
    <div aria-hidden="true" data-developer-watermark="" className="fixed inset-0 z-[2147483000] select-none overflow-hidden"
      style={{ pointerEvents: "none" }}>
      <div className="absolute -inset-[40%] flex -rotate-[24deg] flex-wrap content-start gap-x-[60px] gap-y-[70px] whitespace-nowrap text-[15px] font-semibold leading-none tracking-[0.14em] text-amber-400/[0.085]"
        style={{ fontFamily: '"JetBrains Mono", ui-monospace, monospace' }}>
        {Array.from({ length: REPEATS }, (_, index) => <span key={index}>{text}</span>)}
      </div>
    </div>
  )
}

/** The installed version under the product name; amber on a developer build. */
export function VersionLabel({ className }: { className?: string }) {
  const { version, developerBuild } = useBuildInfo()
  if (!version) return null
  return (
    <p className={cn("text-[10px] leading-tight", developerBuild ? "text-amber-300" : "text-slate-600", className)}
      title={developerBuild ? "Developer build" : undefined}>
      {version}
    </p>
  )
}
