/** A Home Assistant connection, as `GET /api/home-assistant` lists it. */
export type HomeAssistantConnection = {
  id: string
  name: string
  /** RFC 3339. */
  created_at: string | null
  last_used_at: string | null
}

/** A date and time to the minute, in the browser's own format. */
export function connectionTime(value: string | null): string | null {
  if (!value) return null
  const time = new Date(value)
  if (Number.isNaN(time.getTime())) return null
  return time.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
}
