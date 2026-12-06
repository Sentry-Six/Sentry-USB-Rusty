import { requiredByProvider } from "@/lib/setup/notificationFields"
import type { SetupFormData } from "@/lib/setup/types"

export interface ServiceField {
  key: string
  label: string
  placeholder: string
  secret?: boolean
}

export interface Service {
  id: string
  label: string
  enableField: string
  fields: ServiceField[]
}

// The setup wizard's providers (components/setup/steps/NotificationsStep.tsx),
// less its "Mobile App", which is the Sentry Connect app row here.
export const SERVICES: Service[] = [
  {
    id: "pushover", label: "Pushover", enableField: "PUSHOVER_ENABLED",
    fields: [
      { key: "PUSHOVER_USER_KEY", label: "User Key", placeholder: "user_key", secret: true },
      { key: "PUSHOVER_APP_KEY", label: "App Key", placeholder: "app_key", secret: true },
    ],
  },
  {
    id: "gotify", label: "Gotify", enableField: "GOTIFY_ENABLED",
    fields: [
      { key: "GOTIFY_DOMAIN", label: "Domain", placeholder: "https://gotify.example.com" },
      { key: "GOTIFY_APP_TOKEN", label: "App Token", placeholder: "token", secret: true },
      { key: "GOTIFY_PRIORITY", label: "Priority", placeholder: "5" },
    ],
  },
  {
    id: "discord", label: "Discord", enableField: "DISCORD_ENABLED",
    fields: [{ key: "DISCORD_WEBHOOK_URL", label: "Webhook URL", placeholder: "https://discord.com/api/webhooks/...", secret: true }],
  },
  {
    id: "telegram", label: "Telegram", enableField: "TELEGRAM_ENABLED",
    fields: [
      { key: "TELEGRAM_CHAT_ID", label: "Chat ID", placeholder: "123456789" },
      { key: "TELEGRAM_BOT_TOKEN", label: "Bot Token", placeholder: "bot123:abc...", secret: true },
    ],
  },
  {
    id: "ifttt", label: "IFTTT", enableField: "IFTTT_ENABLED",
    fields: [
      { key: "IFTTT_EVENT_NAME", label: "Event Name", placeholder: "event_name" },
      { key: "IFTTT_KEY", label: "Key", placeholder: "key", secret: true },
    ],
  },
  {
    id: "slack", label: "Slack", enableField: "SLACK_ENABLED",
    fields: [{ key: "SLACK_WEBHOOK_URL", label: "Webhook URL", placeholder: "https://hooks.slack.com/...", secret: true }],
  },
  {
    id: "signal", label: "Signal", enableField: "SIGNAL_ENABLED",
    fields: [
      { key: "SIGNAL_URL", label: "Signal CLI URL", placeholder: "http://localhost:8080" },
      { key: "SIGNAL_FROM_NUM", label: "From Number", placeholder: "+1234567890" },
      { key: "SIGNAL_TO_NUM", label: "To Number", placeholder: "+1234567890" },
    ],
  },
  {
    id: "matrix", label: "Matrix", enableField: "MATRIX_ENABLED",
    fields: [
      { key: "MATRIX_SERVER_URL", label: "Server URL", placeholder: "https://matrix.org" },
      { key: "MATRIX_USERNAME", label: "Username", placeholder: "username" },
      { key: "MATRIX_PASSWORD", label: "Password", placeholder: "password", secret: true },
      { key: "MATRIX_ROOM", label: "Room ID", placeholder: "!roomid:matrix.org" },
    ],
  },
  {
    id: "sns", label: "AWS SNS", enableField: "SNS_ENABLED",
    fields: [
      { key: "AWS_REGION", label: "Region", placeholder: "us-east-1" },
      { key: "AWS_ACCESS_KEY_ID", label: "Access Key ID", placeholder: "AKIA...", secret: true },
      { key: "AWS_SECRET_ACCESS_KEY", label: "Secret Key", placeholder: "secret", secret: true },
      { key: "AWS_SNS_TOPIC_ARN", label: "Topic ARN", placeholder: "arn:aws:sns:..." },
    ],
  },
  {
    id: "webhook", label: "Webhook", enableField: "WEBHOOK_ENABLED",
    fields: [{ key: "WEBHOOK_URL", label: "Webhook URL", placeholder: "http://example.com/webhook", secret: true }],
  },
  {
    id: "ntfy", label: "ntfy", enableField: "NTFY_ENABLED",
    fields: [
      { key: "NTFY_URL", label: "URL & Topic", placeholder: "https://ntfy.sh/yourtopic" },
      { key: "NTFY_TOKEN", label: "Access Token", placeholder: "optional", secret: true },
      { key: "NTFY_PRIORITY", label: "Priority", placeholder: "3" },
    ],
  },
]

/** The search id of a service's row. */
export function serviceRowId(service: Service): string {
  return `service-${service.id}`
}

/** Where a service stands: "on" with every required field filled, "partial" with some, else "off". */
export function serviceState(service: Service, data: SetupFormData): "on" | "partial" | "off" {
  const required = requiredByProvider[service.enableField] ?? []
  const filled = required.filter((key) => (data[key] ?? "").trim() !== "").length
  if (required.length > 0 && filled === required.length) return "on"
  return filled > 0 ? "partial" : "off"
}

/** The wizard's partial-fill error (lib/setup/validation.ts `notificationsError`). */
export function partialError(service: Service): string {
  return `Complete all required fields for ${service.label}.`
}

/** The required fields still empty. */
export function missingFields(service: Service, data: SetupFormData): Set<string> {
  return new Set((requiredByProvider[service.enableField] ?? []).filter((key) => !(data[key] ?? "").trim()))
}

export { EVENTS, eventOn } from "@/lib/settings/notifyEvents"
