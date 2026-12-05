/**
 * One Google credential feeds every Google connector, so the refresh lives here
 * once. Returns a short-lived access token; nothing is cached, because each
 * sync runs at most every fifteen minutes.
 */
const TOKEN_URL = 'https://oauth2.googleapis.com/token'

export async function googleAccessToken(): Promise<string> {
  const refresh = process.env.GOOGLE_REFRESH_TOKEN_WORK
  if (!refresh) throw new Error('GOOGLE_REFRESH_TOKEN_WORK is not set')

  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      client_secret: process.env.GOOGLE_CLIENT_SECRET!,
      refresh_token: refresh,
      grant_type: 'refresh_token',
    }),
  })
  const body = (await res.json()) as { access_token?: string; error?: string }
  if (!res.ok || !body.access_token) {
    // invalid_grant here is the signature of the External+Testing 7-day
    // revocation. It should not happen on an Internal app — if it does, the
    // Audience setting has been changed.
    throw new Error(`Google token refresh failed: ${body.error ?? res.status}`)
  }
  return body.access_token
}
