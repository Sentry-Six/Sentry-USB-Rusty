import { EVENTS, SERVICES, serviceRowId } from "@/components/settings/areas/notifications/services"
import type { SearchRow } from "@/lib/settings/search"

const WHERE = "Where they go"
const WHAT = "What you hear about"

export const rows: SearchRow[] = [
  { id: "MOBILE_PUSH_ENABLED", label: "Sentry Connect app", group: WHERE, keywords: "mobile push phone iphone ios android" },
  { id: "paired-phones", label: "Paired phones", group: WHERE, keywords: "mobile devices remove unpair sentry connect" },
  ...SERVICES.map((service) => ({
    id: serviceRowId(service), label: service.label, group: WHERE,
    keywords: `notification service provider ${service.fields.map((field) => field.label).join(" ")}`,
  })),
  { id: "NOTIFICATION_TITLE", label: "Title", group: WHERE, keywords: "notification title name" },
  ...EVENTS.map((event) => ({ id: event.key, label: event.label, group: WHAT, keywords: "event alert notify" })),
]
