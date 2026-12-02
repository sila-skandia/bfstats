// The game's user code (features/game-sign-in), normalised as the API does
// (api/GameSignIn/GameSignInRules.cs): RFC 8628's base-20 consonants, eight of
// them, shown as two groups of four.

export const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'

/** `bcdf ghjk`, `BCDF-GHJK` and `bcdfghjk` are all `BCDF-GHJK`; anything else is null. */
export function normalizeUserCode(typed: string | null | undefined): string | null {
  if (!typed || typed.length > 32) return null
  let out = ''
  for (const c of typed) {
    if (c === '-' || c === ' ' || c === '‐' || c === '‑' || c === '–') continue
    const upper = c.toUpperCase()
    if (!USER_CODE_ALPHABET.includes(upper)) return null
    out += upper
  }
  return out.length === 8 ? `${out.slice(0, 4)}-${out.slice(4)}` : null
}
