import { useEffect, useRef, useState } from "react"
import { holidayClock, newYear } from "@/lib/holiday"
import { cn } from "@/lib/utils"

/**
 * The New Year theme, January 1 and 2 unless switched off in Settings.
 *
 * Behind the page: a night sky with stars, a city skyline along the bottom
 * and slow falling confetti. In front, light enough to read through:
 * fireworks. The first time the web UI opens in a
 * browser tab there is a ten-second show with a "Happy New Year" greeting
 * that fades away; after that a rocket goes up every 8 to 16 seconds. On the
 * page: gold tinsel where the Christmas lights hang, a mirror ball and foil
 * stars where the baubles hang, confetti at the foot of the sidebar, a party
 * hat and the year on the logo, and gold touches in index.css. Nothing takes
 * clicks, the greeting is the only thing over text and it is gone in four
 * seconds, and nothing moves with reduced motion.
 */
export function NewYearScene() {
  // While the greeting shows: how far into it the show is, for picking it up
  // there after the tab was hidden. -1 while it is not showing.
  const [greetingAt, setGreetingAt] = useState(-1)
  // During the opening show the page goes dark like a night sky, so the
  // fireworks light it up and the greeting stands out.
  const [night, setNight] = useState(false)
  return (
    <>
      <Sky /><Skyline /><Confetti />
      <div aria-hidden="true" data-new-year-night="" className="pointer-events-none fixed inset-0 z-[35] transition-opacity duration-[1200ms] ease-out"
        style={{ opacity: night ? 1 : 0, background: "radial-gradient(ellipse 120% 90% at 50% 30%, rgba(8,6,24,0.86), rgba(2,3,10,0.94))" }} />
      <Fireworks onGreeting={setGreetingAt} onNight={setNight} />
      {greetingAt >= 0 && <Greeting key={greetingAt} at={greetingAt} />}
    </>
  )
}

const BEHIND = { position: "fixed", zIndex: -1, pointerEvents: "none" } as const
const GOLD = ["#fef3c7", "#fde68a", "#fbbf24", "#f59e0b"]
const COLORS = ["#fbbf24", "#fde68a", "#e2e8f0", "#2dd4bf", "#f472b6", "#a78bfa", "#38bdf8"]

function reducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

/** How long the greeting shows; the show counts as seen once it has. */
const GREETING_MS = 4200

/** The opening show plays once per browser tab, per New Year. */
function showKey(): string {
  return `sentryusb.newYearShow.${newYear(holidayClock.now())}`
}
function showSeen(): boolean {
  try { return sessionStorage.getItem(showKey()) !== null } catch { return false }
}
function markShowSeen() {
  try { sessionStorage.setItem(showKey(), "1") } catch { /* private mode */ }
}

/** A small seeded random, so the decorations are the same on every render. */
function seeded(seed: number) {
  let s = seed
  return () => {
    s = (s * 16807) % 2147483647
    return (s - 1) / 2147483646
  }
}

// ── the sky ──────────────────────────────────────────────────────────────

const SKY_STARS = (() => {
  const rand = seeded(7)
  return Array.from({ length: 70 }, () => ({
    x: rand() * 100, y: rand() * 62, r: rand() < 0.15 ? 1.4 : 0.7 + rand() * 0.5, delay: rand() * 4, twinkle: rand() < 0.35,
  }))
})()

/** A deep blue-violet glow over the top of the window and a field of small stars. */
function Sky() {
  return (
    <div aria-hidden="true" data-new-year-sky="" style={{ ...BEHIND, inset: 0 }}>
      <div style={{
        position: "absolute", inset: 0,
        background: "radial-gradient(1100px 520px at 50% -12%, rgba(91,33,182,0.28), transparent 70%), radial-gradient(800px 380px at 85% 0%, rgba(30,64,175,0.22), transparent 70%), linear-gradient(180deg, rgba(15,23,42,0.6), transparent 55%)",
      }} />
      <svg className="absolute inset-0 h-full w-full" preserveAspectRatio="none">
        {SKY_STARS.map((s, i) => (
          <circle key={i} cx={`${s.x}%`} cy={`${s.y}%`} r={s.r} fill="#f8fafc"
            className={s.twinkle ? "holiday-bulb" : undefined}
            style={{ opacity: s.twinkle ? 0.9 : 0.45, animationDelay: `${-s.delay}s` }} />
        ))}
      </svg>
    </div>
  )
}

const BUILDINGS = (() => {
  const rand = seeded(11)
  const list: Array<{ x: number; w: number; h: number; spire: boolean; windows: Array<[number, number]> }> = []
  let x = 0
  while (x < 1440) {
    const w = 34 + Math.floor(rand() * 54)
    const h = 34 + Math.floor(rand() * (rand() < 0.2 ? 90 : 52))
    const windows: Array<[number, number]> = []
    for (let wy = 120 - h + 8; wy < 116; wy += 9) {
      for (let wx = x + 6; wx < x + w - 6; wx += 8) if (rand() < 0.18) windows.push([wx, wy])
    }
    list.push({ x, w, h, spire: rand() < 0.12, windows })
    x += w + Math.floor(rand() * 6)
  }
  return list
})()

/** A city skyline along the bottom of the window, faint, with a few lit windows. */
function Skyline() {
  return (
    <svg aria-hidden="true" data-new-year-skyline="" viewBox="0 0 1440 120" preserveAspectRatio="xMidYMax slice"
      style={{ ...BEHIND, left: 0, right: 0, bottom: 0, width: "100%", height: 96 }}>
      <defs>
        <linearGradient id="ny-city" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#1e1b4b" stopOpacity="0.85" />
          <stop offset="1" stopColor="#0b0f1c" stopOpacity="0.95" />
        </linearGradient>
      </defs>
      {BUILDINGS.map((b, i) => (
        <g key={i}>
          <rect x={b.x} y={120 - b.h} width={b.w} height={b.h} fill="url(#ny-city)" />
          {b.spire && <path d={`M${b.x + b.w / 2 - 3} ${120 - b.h} L${b.x + b.w / 2} ${120 - b.h - 22} L${b.x + b.w / 2 + 3} ${120 - b.h} Z`} fill="#1e1b4b" />}
          {b.windows.map(([wx, wy], j) => (
            <rect key={j} x={wx} y={wy} width="3" height="4" fill={j % 4 ? "#fcd34d" : "#e0f2fe"} fillOpacity="0.55" />
          ))}
        </g>
      ))}
    </svg>
  )
}

// ── falling confetti ─────────────────────────────────────────────────────

interface Piece { x: number; y: number; w: number; h: number; speed: number; sway: number; phase: number; spin: number; angle: number; flip: number; color: string }
const AREA_PER_PIECE = 24000
const MAX_PIECES = 70

function piece(width: number, height: number, anywhere: boolean): Piece {
  return {
    x: Math.random() * width,
    y: anywhere ? Math.random() * height : -10,
    w: 4 + Math.random() * 4,
    h: 2 + Math.random() * 2,
    speed: 16 + Math.random() * 26,
    sway: 10 + Math.random() * 18,
    phase: Math.random() * Math.PI * 2,
    spin: (Math.random() - 0.5) * 3,
    angle: Math.random() * Math.PI,
    flip: Math.random() * Math.PI * 2,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
  }
}

/** Slow confetti drifting down behind the page, turning over as it falls. */
function Confetti() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context) return
    let pieces: Piece[] = []
    let width = 0
    let height = 0
    let frame = 0
    let last = 0
    function draw() {
      const c = context!
      c.setTransform(1, 0, 0, 1, 0, 0)
      c.clearRect(0, 0, width, height)
      for (const p of pieces) {
        const x = p.x + Math.sin(p.phase) * p.sway
        const flip = Math.cos(p.flip)
        c.setTransform(Math.cos(p.angle), Math.sin(p.angle), -Math.sin(p.angle) * flip, Math.cos(p.angle) * flip, x, p.y)
        c.globalAlpha = 0.55 + 0.35 * Math.abs(flip)
        c.fillStyle = p.color
        c.fillRect(-p.w / 2, -p.h / 2, p.w, p.h)
      }
      c.setTransform(1, 0, 0, 1, 0, 0)
      c.globalAlpha = 1
    }
    function step(time: number) {
      frame = requestAnimationFrame(step)
      const elapsed = time - last
      if (elapsed < 1000 / 30) return
      const dt = Math.min(elapsed, 100) / 1000
      last = time
      for (const p of pieces) {
        p.y += p.speed * dt
        p.phase += dt * 0.9
        p.angle += p.spin * dt
        p.flip += dt * 3
        if (p.y > height + 10) Object.assign(p, piece(width, height, false))
      }
      draw()
    }
    function start() {
      cancelAnimationFrame(frame)
      frame = 0
      if (reducedMotion()) { draw(); return }
      if (document.hidden) return
      last = performance.now()
      frame = requestAnimationFrame(step)
    }
    function size() {
      width = window.innerWidth
      height = window.innerHeight
      canvas!.width = width
      canvas!.height = height
      const count = Math.min(MAX_PIECES, Math.round((width * height) / AREA_PER_PIECE))
      pieces = Array.from({ length: count }, () => piece(width, height, true))
      start()
    }
    size()
    window.addEventListener("resize", size)
    document.addEventListener("visibilitychange", start)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("resize", size)
      document.removeEventListener("visibilitychange", start)
    }
  }, [])
  return <canvas ref={ref} aria-hidden="true" data-new-year-confetti="" style={{ ...BEHIND, inset: 0, width: "100%", height: "100%" }} />
}

// ── fireworks ────────────────────────────────────────────────────────────

type Kind = "peony" | "willow" | "ring" | "crackle"
interface Rocket { x: number; y: number; vx: number; vy: number; top: number; color: string; kind: Kind }
interface Spark { x: number; y: number; vx: number; vy: number; life: number; max: number; color: string; size: number; drag: number; fall: number; crackle: boolean }
interface Flash { x: number; y: number; life: number; color: string }

const SHOW_MS = 10000
const SHOW_ROCKETS = 26
const QUIET_MIN_MS = 8000
const QUIET_SPREAD_MS = 8000
/** The show's clock steps this often while the page is in view. */
const TICK_MS = 100
const MAX_ROCKETS = 7
const MAX_SPARKS = 1100
/** How long a burst lights up the sky around it, in seconds. */
const FLASH_S = 0.9
const GRAVITY = 60
const SHELL_COLORS = ["#fbbf24", "#f472b6", "#2dd4bf", "#a78bfa", "#38bdf8", "#f8fafc", "#fb7185", "#4ade80"]

/** A soft wash of one colour with no bright centre: a burst lighting the sky. */
function skySprite(color: string): HTMLCanvasElement {
  const size = 64
  const sprite = document.createElement("canvas")
  sprite.width = sprite.height = size
  const c = sprite.getContext("2d")!
  const g = c.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  g.addColorStop(0, `${color}66`)
  g.addColorStop(0.35, `${color}2e`)
  g.addColorStop(1, `${color}00`)
  c.fillStyle = g
  c.fillRect(0, 0, size, size)
  return sprite
}

/** A soft glowing dot for each colour, drawn once. */
function glowSprite(color: string): HTMLCanvasElement {
  const size = 24
  const sprite = document.createElement("canvas")
  sprite.width = sprite.height = size
  const c = sprite.getContext("2d")!
  const g = c.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2)
  g.addColorStop(0, "#ffffff")
  g.addColorStop(0.18, color)
  g.addColorStop(0.45, `${color}55`)
  g.addColorStop(1, `${color}00`)
  c.fillStyle = g
  c.fillRect(0, 0, size, size)
  return sprite
}

/**
 * The fireworks. One clock runs the show and the rockets after it, and it
 * only moves while the page is in view: hide the tab during the show and it
 * carries on from there when the tab is back, so it can't restart or stack.
 * The show counts as seen once it has played in full. However the timing
 * goes, no more than MAX_ROCKETS rockets and MAX_SPARKS sparks are in the air.
 */
function Fireworks({ onGreeting, onNight }: { onGreeting: (at: number) => void; onNight: (on: boolean) => void }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const greet = useRef(onGreeting)
  const dark = useRef(onNight)
  useEffect(() => { greet.current = onGreeting; dark.current = onNight }, [onGreeting, onNight])
  useEffect(() => {
    const canvas = ref.current
    const context = canvas?.getContext("2d")
    if (!canvas || !context || reducedMotion()) return
    const sprites = new Map<string, HTMLCanvasElement>()
    const sprite = (color: string) => {
      let s = sprites.get(color)
      if (!s) { s = glowSprite(color); sprites.set(color, s) }
      return s
    }
    const skies = new Map<string, HTMLCanvasElement>()
    const sky = (color: string) => {
      let s = skies.get(color)
      if (!s) { s = skySprite(color); skies.set(color, s) }
      return s
    }
    let width = 0
    let height = 0
    let frame = 0
    let last = 0
    let rockets: Rocket[] = []
    let sparks: Spark[] = []
    let flashes: Flash[] = []
    function launch(kind?: Kind) {
      if (document.hidden || rockets.length >= MAX_ROCKETS || sparks.length >= MAX_SPARKS) return
      const kinds: Kind[] = ["peony", "peony", "willow", "ring", "crackle"]
      rockets.push({
        x: width * (0.12 + Math.random() * 0.76),
        y: height + 6,
        vx: (Math.random() - 0.5) * 40,
        vy: -(height * 0.85 + Math.random() * height * 0.3),
        top: height * (0.1 + Math.random() * 0.32),
        color: SHELL_COLORS[Math.floor(Math.random() * SHELL_COLORS.length)],
        kind: kind ?? kinds[Math.floor(Math.random() * kinds.length)],
      })
      run()
    }
    function burst(r: Rocket) {
      flashes.push({ x: r.x, y: r.y, life: FLASH_S, color: r.color })
      const second = SHELL_COLORS[Math.floor(Math.random() * SHELL_COLORS.length)]
      const count = r.kind === "ring" ? 54 : r.kind === "willow" ? 80 : 96
      const speed = (r.kind === "willow" ? 100 : 150) + Math.random() * 70
      for (let i = 0; i < count; i++) {
        const angle = (i / count) * Math.PI * 2 + (r.kind === "ring" ? 0 : Math.random() * 0.15)
        const v = r.kind === "ring" ? speed : speed * (0.35 + Math.random() * 0.65)
        const willow = r.kind === "willow"
        const max = willow ? 2.6 + Math.random() * 1.2 : 1.5 + Math.random() * 0.9
        sparks.push({
          x: r.x, y: r.y,
          vx: Math.cos(angle) * v, vy: Math.sin(angle) * v,
          life: max, max,
          color: willow ? GOLD[i % GOLD.length] : i % 3 === 0 ? second : r.color,
          size: willow ? 9 : 11 + Math.random() * 5,
          drag: willow ? 2.2 : 1.2,
          fall: willow ? 1.6 : 1,
          crackle: r.kind === "crackle",
        })
      }
    }
    function step(time: number) {
      const elapsed = time - last
      if (elapsed < 1000 / 45) { frame = requestAnimationFrame(step); return }
      const dt = Math.min(elapsed, 100) / 1000
      last = time
      const c = context!
      // Fade what was drawn, leaving trails on a clear canvas.
      c.globalCompositeOperation = "destination-out"
      c.fillStyle = "rgba(0,0,0,0.2)"
      c.fillRect(0, 0, width, height)
      c.globalCompositeOperation = "lighter"
      for (const r of rockets) {
        r.x += r.vx * dt
        r.y += r.vy * dt
        r.vy += GRAVITY * 2 * dt
        c.globalAlpha = 0.9
        c.drawImage(sprite(r.color), r.x - 6, r.y - 6, 12, 12)
        // Sparks falling off the rocket's tail.
        if (Math.random() < 0.6) {
          sparks.push({ x: r.x, y: r.y + 4, vx: (Math.random() - 0.5) * 20, vy: 30, life: 0.5, max: 0.5, color: "#fde68a", size: 5, drag: 2, fall: 1, crackle: false })
        }
      }
      for (const r of rockets) if (r.y <= r.top || r.vy >= 0) burst(r)
      rockets = rockets.filter((r) => r.y > r.top && r.vy < 0)
      for (const f of flashes) {
        f.life -= dt
        const t = Math.max(0, f.life / FLASH_S)
        // The burst lights up the sky around it: a wide soft glow that fades,
        // and a bright core.
        const glow = night ? 380 : 240
        c.globalAlpha = t * t * (night ? 0.35 : 0.15)
        c.drawImage(sky(f.color), f.x - glow / 2, f.y - glow / 2, glow, glow)
        c.globalAlpha = Math.min(1, t * 1.6) * 0.25
        c.drawImage(sprite(f.color), f.x - 22, f.y - 22, 44, 44)
      }
      flashes = flashes.filter((f) => f.life > 0)
      for (const s of sparks) {
        s.vx -= s.vx * s.drag * dt
        s.vy -= s.vy * s.drag * dt
        s.vy += GRAVITY * s.fall * dt
        s.x += s.vx * dt
        s.y += s.vy * dt
        s.life -= dt
        const fading = s.crackle && s.life < s.max * 0.45
        let alpha = Math.min(1, (s.life / s.max) * 1.5)
        if (fading) alpha *= Math.random() < 0.5 ? 1.4 : 0.1
        c.globalAlpha = Math.max(0, Math.min(1, alpha))
        const size = s.size * (0.6 + 0.4 * (s.life / s.max))
        c.drawImage(sprite(fading ? "#ffffff" : s.color), s.x - size / 2, s.y - size / 2, size, size)
      }
      sparks = sparks.filter((s) => s.life > 0)
      c.globalAlpha = 1
      c.globalCompositeOperation = "source-over"
      if (rockets.length || sparks.length || flashes.length) {
        frame = requestAnimationFrame(step)
      } else {
        // Nothing in the air: stop drawing until the next rocket.
        frame = 0
        c.clearRect(0, 0, width, height)
      }
    }
    function run() {
      if (frame) return
      last = performance.now()
      frame = requestAnimationFrame(step)
    }
    function size() {
      width = window.innerWidth
      height = window.innerHeight
      canvas!.width = width
      canvas!.height = height
    }
    function onVisibility() {
      if (!document.hidden) return
      cancelAnimationFrame(frame)
      frame = 0
      rockets = []
      sparks = []
      flashes = []
      context!.clearRect(0, 0, width, height)
    }

    size()
    let showing = !showSeen()
    const plan: { at: number; kind?: Kind }[] = showing
      ? [
          ...Array.from({ length: SHOW_ROCKETS }, (_, i) => ({ at: 200 + (i / SHOW_ROCKETS) * (SHOW_MS - 2000) + Math.random() * 400 })),
          // A finale: five shells at once.
          ...Array.from({ length: 5 }, (_, i) => ({ at: SHOW_MS - 1600 + i * 120, kind: (i % 2 ? "willow" : "peony") as Kind })),
        ].sort((x, y) => x.at - y.at)
      : []
    let clock = 0
    let lastTick = performance.now()
    let nextQuiet = showing ? SHOW_MS + QUIET_MIN_MS : 1500
    let greeting = false
    let night = false
    function tick() {
      const now = performance.now()
      // Real time in view; a long gap (the tab was hidden, or the page was
      // busy) counts as one step, so nothing is skipped or bunched up.
      const step = Math.min(now - lastTick, 1000)
      lastTick = now
      if (document.hidden) {
        if (greeting) { greeting = false; greet.current(-1) }
        if (night) { night = false; dark.current(false) }
        return
      }
      clock += step
      if (showing) {
        // The page stays dark until the finale has burst.
        const wantNight = clock < SHOW_MS - 800
        if (wantNight !== night) { night = wantNight; dark.current(wantNight) }
        if (clock < GREETING_MS && !greeting) { greeting = true; greet.current(clock) }
        if (clock >= GREETING_MS && greeting) { greeting = false; greet.current(-1) }
        while (plan.length && plan[0].at <= clock) launch(plan.shift()!.kind)
        if (clock >= SHOW_MS) { showing = false; markShowSeen() }
        return
      }
      if (clock >= nextQuiet) {
        launch()
        if (Math.random() < 0.3) window.setTimeout(() => launch(), 500 + Math.random() * 700)
        nextQuiet = clock + QUIET_MIN_MS + Math.random() * QUIET_SPREAD_MS
      }
    }
    const director = window.setInterval(tick, TICK_MS)
    tick()
    window.addEventListener("resize", size)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      cancelAnimationFrame(frame)
      window.clearInterval(director)
      if (greeting) greet.current(-1)
      if (night) dark.current(false)
      window.removeEventListener("resize", size)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])
  // In front of the cards (their glass would hide it), below dialogs, and
  // added to the light under it so text stays readable.
  return <canvas ref={ref} aria-hidden="true" data-new-year-fireworks=""
    style={{ position: "fixed", zIndex: 40, pointerEvents: "none", mixBlendMode: "screen", inset: 0, width: "100%", height: "100%" }} />
}

/**
 * "Happy New Year", the year in gold and who it's from, for the first four
 * seconds of the show. `at` is how far in the show is, so after the tab was
 * hidden it picks up where it was.
 */
function Greeting({ at }: { at: number }) {
  return (
    <div aria-hidden="true" data-new-year-greeting="" style={{ animationDelay: `-${at}ms` }}
      className="ny-greeting pointer-events-none fixed inset-x-0 top-[20%] z-[60] flex flex-col items-center px-4 text-center [text-shadow:0_2px_12px_rgba(0,0,0,0.85),0_0_2px_rgba(0,0,0,0.9)]">
      <span className="text-[clamp(18px,2.8vw,30px)] font-bold uppercase tracking-[0.35em] text-amber-50">Happy New Year</span>
      <span className="ny-gold-text mt-1 text-[clamp(64px,12vw,144px)] font-black leading-none tracking-tight [text-shadow:none]">{newYear(holidayClock.now())}</span>
      <span className="mt-3 text-[clamp(17px,2.4vw,26px)] font-semibold tracking-[0.06em] text-amber-50">from the Sentry Six team</span>
    </div>
  )
}

// ── decorations on the page ─────────────────────────────────────────────

/** Tracks an element's width, for laying out tinsel by length. */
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

const SWAG = 44
const STAR_PATH = "M10 0 L12.6 7 L20 7.6 L14.2 12.3 L16.2 19.5 L10 15.4 L3.8 19.5 L5.8 12.3 L0 7.6 L7.4 7 Z"

/**
 * Gold tinsel draped along the top edge of its positioned parent, in the 16px
 * above the parent's content, with a foil star hanging from every other dip.
 */
export function NewYearTinsel({ className }: { className?: string }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const count = width ? Math.max(2, Math.round(width / SWAG)) : 0
  const step = count ? width / count : 0
  const swags = Array.from({ length: count }, (_, i) => `Q ${(i + 0.5) * step} 11 ${(i + 1) * step} 1.5`).join(" ")
  return (
    <div ref={ref} aria-hidden="true" data-new-year-tinsel="" className={cn("pointer-events-none absolute inset-x-0 top-0 h-4", className)}>
      {count > 0 && (
        <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox={`0 0 ${width} 16`} preserveAspectRatio="none">
          <path d={`M 0 1.5 ${swags}`} fill="none" stroke="#b45309" strokeWidth="3.2" strokeLinecap="round" />
          <path d={`M 0 1.5 ${swags}`} fill="none" stroke="#fbbf24" strokeWidth="2.4" strokeDasharray="1.2 1.6" strokeLinecap="round" />
          <path d={`M 0 1.5 ${swags}`} fill="none" stroke="#fef3c7" strokeWidth="1" strokeDasharray="0.6 3.4" />
        </svg>
      )}
      {Array.from({ length: count }, (_, i) => i % 2 === 0 && (
        <svg key={i} viewBox="0 0 20 20" className="holiday-star absolute"
          style={{ left: (i + 0.5) * step - 5, top: 9, width: 10, height: 10, animationDelay: `${-((i * 0.9) % 4.2)}s`, filter: "drop-shadow(0 0 3px #fbbf24)" }}>
          <path d={STAR_PATH} fill={i % 4 ? "#e2e8f0" : "#fbbf24"} />
        </svg>
      ))}
    </div>
  )
}

/**
 * A mirror ball and two foil stars hanging from the top of the sidebar, in
 * the free space to the right of the product name.
 */
export function NewYearOrnaments() {
  return (
    <div aria-hidden="true" data-new-year-ornaments="" className="pointer-events-none absolute right-0 top-0 h-14 w-16">
      <span className="holiday-sway absolute top-0 flex flex-col items-center" style={{ right: 24 }}>
        <span className="h-[18px] w-px bg-slate-300/50" />
        <span className="h-[3px] w-[5px] rounded-t-[1px] bg-slate-300" />
        <span className="ny-mirror-ball relative h-[18px] w-[18px] rounded-full shadow-[0_0_10px_rgba(226,232,240,0.35)]">
          <span className="holiday-star absolute left-[3px] top-[2px] h-[5px] w-[5px] rounded-full bg-white" />
        </span>
      </span>
      {[{ right: 50, drop: 10, size: 10, color: "#fbbf24", delay: 0.8 }, { right: 6, drop: 22, size: 9, color: "#e2e8f0", delay: 2 }].map((s) => (
        <span key={s.right} className="holiday-sway absolute top-0 flex flex-col items-center" style={{ right: s.right, animationDelay: `${-s.delay}s` }}>
          <span className="w-px bg-amber-200/50" style={{ height: s.drop }} />
          <svg viewBox="0 0 20 20" style={{ width: s.size, height: s.size, filter: `drop-shadow(0 0 3px ${s.color})` }}>
            <path d={STAR_PATH} fill={s.color} />
          </svg>
        </span>
      ))}
    </div>
  )
}

const PILE = (() => {
  const rand = seeded(23)
  return Array.from({ length: 46 }, () => ({
    x: rand() * 224, y: 8 + rand() * 11, w: 3 + rand() * 4, h: 1.6 + rand() * 1.6, r: rand() * 180, color: COLORS[Math.floor(rand() * COLORS.length)],
  }))
})()

/** Confetti and two curls of streamer at the foot of the sidebar. */
export function NewYearConfettiPile() {
  return (
    <div aria-hidden="true" data-new-year-pile="" className="pointer-events-none relative h-5 shrink-0 overflow-hidden">
      <svg className="absolute inset-x-0 bottom-0 h-5 w-full" viewBox="0 0 224 20" preserveAspectRatio="none">
        <path d="M18 18 C26 8 34 20 42 12 C48 6 54 14 58 9" fill="none" stroke="#f472b6" strokeWidth="1.4" strokeLinecap="round" opacity="0.8" />
        <path d="M150 19 C158 10 168 20 176 11 C182 5 190 13 196 8" fill="none" stroke="#2dd4bf" strokeWidth="1.4" strokeLinecap="round" opacity="0.8" />
        {PILE.map((p, i) => (
          <rect key={i} x={p.x} y={p.y} width={p.w} height={p.h} fill={p.color} opacity="0.85" transform={`rotate(${p.r} ${p.x} ${p.y})`} />
        ))}
      </svg>
    </div>
  )
}

/** A gold party hat on the brand mark and the year under it. */
export function BrandNewYearHat() {
  const year = newYear(holidayClock.now())
  return (
    <>
      <svg aria-hidden="true" data-new-year-hat="" viewBox="0 0 22 26"
        className="pointer-events-none absolute -left-[2px] -top-[17px] h-[26px] w-[22px] -rotate-[14deg] drop-shadow-[0_1px_1px_rgba(0,0,0,0.5)]">
        <path d="M11 3 L19 23 L3 23 Z" fill="#f59e0b" />
        <path d="M11 3 L13.2 8.5 L8.8 8.5 Z M7.6 11.5 L14.4 11.5 L15.6 14.5 L6.4 14.5 Z M5.2 17.5 L16.8 17.5 L18 20.5 L4 20.5 Z" fill="#fde68a" />
        <rect x="2" y="21.5" width="18" height="3" rx="1.5" fill="#fef3c7" />
        <circle cx="11" cy="3" r="2.4" fill="#fef3c7" />
      </svg>
      <span aria-hidden="true" data-new-year-year=""
        className="pointer-events-none absolute -bottom-[8px] left-1/2 -translate-x-1/2 rounded-[4px] bg-amber-400 px-[3px] text-[8px] font-bold leading-[11px] text-slate-900 shadow-[0_1px_2px_rgba(0,0,0,0.5)]">
        {year}
      </span>
    </>
  )
}
