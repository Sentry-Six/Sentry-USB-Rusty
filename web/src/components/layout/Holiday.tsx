import { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useHolidayRootMark, useHolidaySeason } from "@/lib/holiday"
import { BrandNewYearHat, NewYearConfettiPile, NewYearOrnaments, NewYearScene, NewYearTinsel } from "@/components/layout/NewYear"
import { cn } from "@/lib/utils"

/**
 * The Christmas theme, through December unless switched off in Settings
 * (the Pi switches it off from December 26, see holiday.ts): snow, stars and a snow drift behind the page; strings of lights,
 * ornaments, a Santa hat and a snowy sidebar foot; red and gold touches and
 * a candy-cane mark on the active page (index.css). Nothing takes clicks or
 * sits over text, everything sits below dialogs and the developer
 * watermark, and nothing moves with reduced motion.
 */
export function HolidayTheme() {
  const season = useHolidaySeason()
  useHolidayRootMark(season)
  if (season === "christmas") return createPortal(<><Stars /><Snow /><WindowDrift /></>, document.body)
  if (season === "new_year") return createPortal(<NewYearScene />, document.body)
  return null
}

/** Behind everything on the page: under cards, dialogs and the watermark. */
const BEHIND = { position: "fixed", zIndex: -1, pointerEvents: "none" } as const

interface Flake { x: number; y: number; size: number; speed: number; sway: number; phase: number; alpha: number; crystal: boolean; spin: number; angle: number }

const FRAME_MS = 1000 / 30
const AREA_PER_DOT = 13000
const MAX_DOTS = 120
const AREA_PER_CRYSTAL = 55000
const MAX_CRYSTALS = 26
const CRYSTAL_PX = 24

function flake(width: number, height: number, anywhere: boolean, crystal: boolean): Flake {
  const size = crystal ? 7 + Math.random() * 6 : 0.7 + Math.random() * 1.7
  return {
    x: Math.random() * width,
    y: anywhere ? Math.random() * height : -CRYSTAL_PX,
    size,
    speed: crystal ? 14 + Math.random() * 12 : 9 + size * 11 + Math.random() * 6,
    sway: 6 + Math.random() * 16,
    phase: Math.random() * Math.PI * 2,
    alpha: crystal ? 0.35 + Math.random() * 0.3 : 0.2 + Math.random() * 0.4,
    crystal,
    spin: (Math.random() - 0.5) * 0.8,
    angle: Math.random() * Math.PI,
  }
}

/** One six-armed snowflake, drawn once and stamped for every crystal. */
function crystalSprite(): HTMLCanvasElement {
  const sprite = document.createElement("canvas")
  sprite.width = sprite.height = CRYSTAL_PX
  const c = sprite.getContext("2d")
  if (!c) return sprite
  const mid = CRYSTAL_PX / 2
  const arm = mid - 1.5
  c.translate(mid, mid)
  c.strokeStyle = "#eef3fb"
  c.lineCap = "round"
  c.lineWidth = 1.6
  for (let i = 0; i < 6; i++) {
    c.beginPath()
    c.moveTo(0, 0)
    c.lineTo(0, -arm)
    c.moveTo(0, -arm * 0.55)
    c.lineTo(-arm * 0.28, -arm * 0.8)
    c.moveTo(0, -arm * 0.55)
    c.lineTo(arm * 0.28, -arm * 0.8)
    c.stroke()
    c.rotate(Math.PI / 3)
  }
  c.fillStyle = "#eef3fb"
  c.beginPath()
  c.arc(0, 0, 1.8, 0, Math.PI * 2)
  c.fill()
  return sprite
}

/**
 * Snow on one canvas fixed behind the page: up to 120 small flakes and 26
 * six-armed crystals in a slow, shifting breeze, at 30 frames a second and
 * one canvas pixel per CSS pixel. It stops while the tab is hidden and
 * draws a single still frame with reduced motion.
 */
function Snow() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context) return
    const still = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sprite = crystalSprite()
    let flakes: Flake[] = []
    let width = 0
    let height = 0
    let frame = 0
    let last = 0
    let clock = 0

    function draw() {
      const c = context!
      c.setTransform(1, 0, 0, 1, 0, 0)
      c.clearRect(0, 0, width, height)
      c.fillStyle = "#e8eef7"
      for (const f of flakes) {
        const x = f.x + Math.sin(f.phase) * f.sway
        c.globalAlpha = f.alpha
        if (f.crystal) {
          const scale = f.size / (CRYSTAL_PX / 2)
          const cos = Math.cos(f.angle) * scale
          const sin = Math.sin(f.angle) * scale
          c.setTransform(cos, sin, -sin, cos, x, f.y)
          c.drawImage(sprite, -CRYSTAL_PX / 2, -CRYSTAL_PX / 2)
          c.setTransform(1, 0, 0, 1, 0, 0)
        } else {
          c.beginPath()
          c.arc(x, f.y, f.size, 0, Math.PI * 2)
          c.fill()
        }
      }
    }
    function step(time: number) {
      frame = requestAnimationFrame(step)
      const elapsed = time - last
      if (elapsed < FRAME_MS) return
      // A long gap (a stalled tab) moves the snow one frame, not all at once.
      const seconds = Math.min(elapsed, 100) / 1000
      last = time
      clock += seconds
      const breeze = 5 + Math.sin(clock * 0.09) * 9
      for (const f of flakes) {
        f.y += f.speed * seconds
        f.x += breeze * seconds * (f.crystal ? 1.3 : 1)
        f.phase += seconds * 0.8
        f.angle += f.spin * seconds
        if (f.x > width + CRYSTAL_PX) f.x -= width + CRYSTAL_PX * 2
        else if (f.x < -CRYSTAL_PX) f.x += width + CRYSTAL_PX * 2
        if (f.y > height + CRYSTAL_PX) Object.assign(f, flake(width, height, false, f.crystal))
      }
      draw()
    }
    function stop() {
      cancelAnimationFrame(frame)
      frame = 0
    }
    function start() {
      stop()
      if (still.matches) {
        draw()
        return
      }
      if (document.hidden) return
      last = performance.now()
      frame = requestAnimationFrame(step)
    }
    function size() {
      width = window.innerWidth
      height = window.innerHeight
      canvas!.width = width
      canvas!.height = height
      const area = width * height
      const dots = Math.min(MAX_DOTS, Math.round(area / AREA_PER_DOT))
      const crystals = Math.min(MAX_CRYSTALS, Math.round(area / AREA_PER_CRYSTAL))
      flakes = [
        ...Array.from({ length: dots }, () => flake(width, height, true, false)),
        ...Array.from({ length: crystals }, () => flake(width, height, true, true)),
      ]
      start()
    }
    let resizing = 0
    function onResize() {
      cancelAnimationFrame(resizing)
      resizing = requestAnimationFrame(size)
    }

    size()
    window.addEventListener("resize", onResize)
    document.addEventListener("visibilitychange", start)
    still.addEventListener("change", start)
    return () => {
      stop()
      cancelAnimationFrame(resizing)
      window.removeEventListener("resize", onResize)
      document.removeEventListener("visibilitychange", start)
      still.removeEventListener("change", start)
    }
  }, [])
  return (
    <canvas ref={ref} aria-hidden="true" data-holiday-snow=""
      style={{ ...BEHIND, inset: 0, width: "100%", height: "100%" }} />
  )
}

const STARS: Array<{ left: string; top: number; size: number; color: string; delay: number }> = [
  { left: "22%", top: 34, size: 13, color: "#fde68a", delay: 0 },
  { left: "37%", top: 78, size: 8, color: "#f8fafc", delay: 1.4 },
  { left: "51%", top: 26, size: 10, color: "#fcd34d", delay: 2.6 },
  { left: "64%", top: 92, size: 7, color: "#f8fafc", delay: 0.7 },
  { left: "76%", top: 44, size: 14, color: "#fde68a", delay: 3.3 },
  { left: "88%", top: 104, size: 8, color: "#fcd34d", delay: 1.9 },
  { left: "95%", top: 30, size: 9, color: "#f8fafc", delay: 2.2 },
]

/** A few twinkling four-point stars across the top of the window, behind the page. */
function Stars() {
  return (
    <div aria-hidden="true" data-holiday-stars="" style={{ ...BEHIND, inset: "0 0 auto 0", height: 130 }}>
      {STARS.map((star, i) => (
        <svg key={i} className="holiday-star absolute" viewBox="0 0 20 20"
          style={{ left: star.left, top: star.top, width: star.size, height: star.size, animationDelay: `${-star.delay}s`, filter: `drop-shadow(0 0 3px ${star.color})` }}>
          <path d="M10 0 C11 7 13 9 20 10 C13 11 11 13 10 20 C9 13 7 11 0 10 C7 9 9 7 10 0 Z" fill={star.color} />
        </svg>
      ))}
    </div>
  )
}

/**
 * Mounds of snow, front and back layers for depth. The window's drift is
 * faint, since page text can sit in front of it; the sidebar's has its own
 * room and is brighter.
 */
function DriftShape({ back, front, faint }: { back: string; front: string; faint?: boolean }) {
  return (
    <>
      <path d={back} fill="#c9d6e8" fillOpacity={faint ? 0.08 : 0.4} />
      <path d={front} fill="#eef3fb" fillOpacity={faint ? 0.14 : 0.75} />
      {faint && <path d={front.replace(/ V48 H0 Z$/, "")} fill="none" stroke="#eef3fb" strokeOpacity="0.3" strokeWidth="1.2" />}
    </>
  )
}

/** Snow piled along the bottom of the window, behind the page. */
function WindowDrift() {
  return (
    <svg aria-hidden="true" data-holiday-drift="" viewBox="0 0 1440 48" preserveAspectRatio="xMidYMax slice"
      style={{ ...BEHIND, left: 0, right: 0, bottom: 0, width: "100%", height: 44 }}>
      <DriftShape faint
        back="M0 30 C90 14 170 26 260 20 C360 12 430 28 540 22 C650 14 720 30 830 21 C940 12 1020 26 1120 19 C1220 12 1320 28 1440 18 V48 H0 Z"
        front="M0 36 C70 26 150 40 230 32 C320 22 380 38 470 33 C580 26 640 42 750 34 C860 24 930 40 1030 33 C1130 26 1200 40 1300 31 C1360 26 1410 34 1440 30 V48 H0 Z" />
    </svg>
  )
}

/** Snow resting at the foot of the sidebar. It takes its own room at the end of the column. */
export function SidebarDrift() {
  const season = useHolidaySeason()
  if (season === "new_year") return <NewYearConfettiPile />
  if (season !== "christmas") return null
  return (
    <div aria-hidden="true" className="pointer-events-none relative h-5 shrink-0 overflow-hidden">
      <svg className="absolute inset-x-0 bottom-0 h-5 w-full" viewBox="0 0 224 20" preserveAspectRatio="none">
        <DriftShape
          back="M0 10 C20 4 40 9 62 7 C86 4 104 10 128 8 C152 5 172 10 196 6 C208 4 218 7 224 6 V20 H0 Z"
          front="M0 13 C16 9 34 15 52 12 C74 8 92 15 116 12 C140 9 158 16 182 12 C200 9 214 13 224 11 V20 H0 Z" />
      </svg>
    </div>
  )
}

const BULB_COLORS = ["#ef4444", "#fbbf24", "#22c55e", "#3b82f6", "#f472b6", "#f97316", "#a78bfa"]
const BULB_SPACING = 22

/** Tracks an element's width, for laying out lights by length. */
function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    setWidth(element.clientWidth)
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => setWidth(element.clientWidth))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

/**
 * A string of coloured lights hanging along the top edge of its positioned
 * parent, in the 16px above the parent's content, one bulb about every 22px.
 */
export function HolidayLights({ className }: { className?: string }) {
  const season = useHolidaySeason()
  if (season === "new_year") return <NewYearTinsel className={className} />
  if (season !== "christmas") return null
  return <LightString className={className} />
}

function LightString({ className }: { className?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const count = width ? Math.max(3, Math.round(width / BULB_SPACING)) : 0
  const step = count ? width / count : 0
  const wire = Array.from({ length: count }, (_, i) => `Q ${(i + 0.5) * step} 9 ${(i + 1) * step} 1.5`).join(" ")
  return (
    <div ref={ref} aria-hidden="true" data-holiday-lights="" className={cn("pointer-events-none absolute inset-x-0 top-0 h-4", className)}>
      {count > 0 && (
        <svg className="absolute inset-0 h-full w-full" viewBox={`0 0 ${width} 16`} preserveAspectRatio="none">
          <path d={`M 0 1.5 ${wire}`} fill="none" stroke="#1f5130" strokeWidth="1.2" />
        </svg>
      )}
      {Array.from({ length: count }, (_, i) => {
        const color = BULB_COLORS[i % BULB_COLORS.length]
        return (
          <span key={i} className="absolute top-[4px] flex w-[6px] -translate-x-1/2 flex-col items-center"
            style={{ left: (i + 0.5) * step, rotate: `${i % 2 ? 14 : -14}deg`, transformOrigin: "50% 0" }}>
            <span className="h-[3px] w-[4px] rounded-[1px] bg-[#3f5d45]" />
            <span className="holiday-bulb -mt-px h-[8px] w-[6px] rounded-[50%_50%_50%_50%/40%_40%_60%_60%]"
              style={{ background: `radial-gradient(circle at 35% 30%, #fff8 0 18%, ${color} 45%)`, boxShadow: `0 1px 6px 1px ${color}`, animationDelay: `${-((i * 1.37) % 3.4)}s` }} />
          </span>
        )
      })}
    </div>
  )
}

const ORNAMENTS = [
  { right: 40, drop: 15, size: 10, color: "#dc2626", shine: "#fca5a5", delay: 0 },
  { right: 25, drop: 27, size: 12, color: "#d4a017", shine: "#fde68a", delay: 1.2 },
  { right: 10, drop: 12, size: 9, color: "#15803d", shine: "#86efac", delay: 2.1 },
]

/**
 * Three baubles hanging from the top of the sidebar, in the free space to
 * the right of the product name. Only for the full-width sidebar.
 */
export function HolidayOrnaments() {
  const season = useHolidaySeason()
  if (season === "new_year") return <NewYearOrnaments />
  if (season !== "christmas") return null
  return (
    <div aria-hidden="true" data-holiday-ornaments="" className="pointer-events-none absolute right-0 top-0 h-12 w-14">
      {ORNAMENTS.map((o, i) => (
        <span key={i} className="holiday-sway absolute top-0 flex flex-col items-center"
          style={{ right: o.right, animationDelay: `${-o.delay}s` }}>
          <span className="w-px bg-amber-200/50" style={{ height: o.drop }} />
          <span className="h-[3px] w-[4px] rounded-t-[1px] bg-amber-300" />
          <span className="rounded-full shadow-[0_2px_4px_rgba(0,0,0,0.5)]"
            style={{ width: o.size, height: o.size, background: `radial-gradient(circle at 32% 30%, ${o.shine} 0 12%, ${o.color} 55%, color-mix(in srgb, ${o.color} 60%, black))` }} />
        </span>
      ))}
    </div>
  )
}

/**
 * A Santa hat on the brand mark and a sprig of holly at its corner. Put it
 * inside the mark's (relative) tile.
 */
export function BrandHolidayHat() {
  const season = useHolidaySeason()
  if (season === "new_year") return <BrandNewYearHat />
  if (season !== "christmas") return null
  return (
    <>
      <svg aria-hidden="true" data-holiday-hat="" viewBox="0 0 30 22"
        className="pointer-events-none absolute -left-[3px] -top-[13px] h-[22px] w-[30px] -rotate-[8deg] drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]">
        <path d="M4 17 C6 8 11 3 18 3 C23 3 26 7 26 12 L23.5 13 C23 10 21 8.5 18.5 9.5 C21 11.5 23 14 24 17 Z" fill="#c8102e" />
        <path d="M18.5 9.5 C21 11.5 23 14 24 17 L20 17 C19.5 14 18.5 11.5 18.5 9.5 Z" fill="#8f0b20" />
        <rect x="2" y="15" width="24" height="6" rx="3" fill="#f4f7fb" />
        <circle cx="25.5" cy="13" r="3.2" fill="#f8fafc" />
      </svg>
      <svg aria-hidden="true" data-holiday-holly="" viewBox="0 0 16 14"
        className="pointer-events-none absolute -bottom-[5px] -right-[6px] h-[14px] w-[16px] drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]">
        <path d="M8 8 C6 6 3 7 1 5 C2 8 1 10 3 12 C5 11 7 11 8 8 Z" fill="#15803d" />
        <path d="M8 8 C10 6 13 7 15 5 C14 8 15 10 13 12 C11 11 9 11 8 8 Z" fill="#166534" />
        <circle cx="6.6" cy="6.6" r="1.8" fill="#dc2626" />
        <circle cx="9.4" cy="6.6" r="1.8" fill="#b91c1c" />
        <circle cx="8" cy="4.4" r="1.8" fill="#ef4444" />
      </svg>
    </>
  )
}
