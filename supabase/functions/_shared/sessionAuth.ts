const EMAIL_LINK_METHODS = new Set(['otp', 'recovery'])

/**
 * True when the access token belongs to a session opened from an emailed link
 * (password recovery, signup confirmation). Such sessions may only change the
 * password, so edge functions refuse them. Call only after auth.getUser has
 * verified this same token; an undecodable payload is treated as a link session.
 */
export function isEmailLinkSession(accessToken: string): boolean {
  const payload = decodeJwtPayload(accessToken)
  if (!payload) return true
  const amr = payload.amr
  if (!Array.isArray(amr)) return false
  return amr.some((entry) => {
    const method = typeof entry === 'string' ? entry : (entry as { method?: unknown } | null)?.method
    return typeof method === 'string' && EMAIL_LINK_METHODS.has(method)
  })
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))
    const payload = JSON.parse(new TextDecoder().decode(bytes))
    return payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null
  } catch {
    return null
  }
}
