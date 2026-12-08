/** Peso display helpers. Amounts are authored as plain numbers everywhere else;
 *  these decide how many decimals the UI actually shows. */

export function formatPeso(n: number) {
  return (
    '₱' +
    n.toLocaleString('en-PH', { minimumFractionDigits: n >= 1000 ? 0 : 0, maximumFractionDigits: n % 1 === 0 ? 0 : 2 })
  )
}

/** The jackpot always shows centavos, the way PCSO publishes it. */
export function formatJackpot(n: number) {
  return '₱' + n.toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Short form for the game chips and multiplier buttons. */
export function formatCompactPeso(n: number) {
  if (n >= 1_000_000) return '₱' + (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M'
  if (n >= 1_000) return '₱' + (n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1) + 'K'
  return '₱' + n
}

// A draw is held in Manila, so it is read in Manila's time wherever the reader
// is: "9:00 PM" must mean the hour the balls drop, not a local one.
const drawFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'Asia/Manila'
})
const drawDayFormatter = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  timeZone: 'Asia/Manila'
})

/**
 * A ticket's draw from its stored `drawDate` (`YYYY-MM-DD`) and `drawTime`
 * (`HH:mm`), both Manila wall-clock. An em dash for a ticket bought before
 * draws were recorded on tickets.
 */
export const formatDateTime = (drawDate: string | null, drawTime: string | null) => {
  if (drawDate === null) return '—'
  // Noon stands in for a missing time so the date cannot slip a day.
  const at = new Date(`${drawDate}T${drawTime ?? '12:00'}:00+08:00`)
  if (Number.isNaN(at.getTime())) return drawDate
  return (drawTime === null ? drawDayFormatter : drawFormatter).format(at)
}

export const formatDate = (drawDate: string | null) => {
  if (drawDate === null) return '—'

  // Noon avoids shifting the date due to timezone conversion.
  const at = new Date(`${drawDate}T12:00:00+08:00`)
  if (Number.isNaN(at.getTime())) return drawDate

  return drawDayFormatter.format(at)
}
