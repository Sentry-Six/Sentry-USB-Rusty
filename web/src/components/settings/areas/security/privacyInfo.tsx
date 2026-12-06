// What the privacy info buttons say, word for word (as the old Privacy card had them).

export function DeviceCountingInfo() {
  return <>
    <p>Optional: share a pseudonymous device ID and running software version to count devices and show their latest reported versions.</p>
    <p>Reports run after startup, when enabled, and daily, with retries if offline. The ID is a salted hash of the board serial, which keeps it stable across reinstalls; the salt is public in the source code. Devices without a readable hardware serial are not counted.</p>
    <p>The server keeps the latest version and first/last report times until deletion. A private maintainers' Discord channel gets each new device's version and first-seen time. Turning this off stops future reports.</p>
    <p>Turning this off does not erase data sent earlier. Email <a href="mailto:privacy@sentry-six.com" className="text-blue-400 underline">privacy@sentry-six.com</a> to request deletion.</p>
  </>
}

export function DataWeSendInfo() {
  return <>
    <div className="divide-y divide-white/5">
      <FlowRow
        when="Device counting (when enabled)"
        what="Pseudonymous device ID and running version"
        note="After startup, when enabled, and daily. Stores the latest version and first/last report times; retries if offline."
      />
      <FlowRow
        when="Sentry Cloud (if paired)"
        what="Pairing details (code, public keys, hostname, board and version info, last 4 MAC digits) + drive, charging and Home data, encrypted on the Pi"
        note="Unpair to stop this."
      />
      <FlowRow
        when="AI Support & Help (when used)"
        what="Messages, product/software version, SBC model, selected non-secret support settings, the Pi connection's public IP for abuse prevention + diagnostics you explicitly approve"
        note="Anthropic processes messages. Redacted chats stay on Sentry Six servers in Canada up to 90 days after the last activity and may be reviewed; approved diagnostics stay 7 days."
      />
      <FlowRow
        when="Wraps / lock chime submissions"
        what="The file, display name and vehicle model + your IP for rate-limiting"
        note="No device fingerprint."
      />
      <FlowRow
        when="Phone push pairing"
        what="Random pairing ID and secret, the Pi's hostname, and notification text (relayed to Apple or Google)"
        note="Hostname cleared when the last phone unpairs; inactive unpaired records deleted after 90 days."
      />
    </div>
    <div className="tile-divider" />
    <div className="flex flex-col gap-1">
      <a href="https://sentry-six.com/privacy" target="_blank" rel="noopener noreferrer" className="t-sm text-blue-400 hover:text-blue-300">
        Full privacy policy ↗
      </a>
      <a href="https://github.com/Sentry-Six/Sentry-USB-Rusty/wiki/Privacy" target="_blank" rel="noopener noreferrer" className="t-sm text-blue-400 hover:text-blue-300">
        Wiki: what each flow does ↗
      </a>
    </div>
  </>
}

function FlowRow({ when, what, note }: { when: string; what: string; note?: string }) {
  return (
    <div className="py-2">
      <p className="text-sm font-semibold text-slate-200">{when}</p>
      <p className="mt-0.5 text-sm text-slate-300">{what}</p>
      {note && <p className="mt-0.5 text-sm text-slate-400">{note}</p>}
    </div>
  )
}
