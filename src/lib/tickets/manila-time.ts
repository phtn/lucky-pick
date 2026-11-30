export const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000
export const DAY_MS = 24 * 60 * 60 * 1000

/** The UTC timestamp for midnight at the start of this Manila calendar day. */
export const startOfManilaDay = (timestamp: number) =>
  Math.floor((timestamp + MANILA_OFFSET_MS) / DAY_MS) * DAY_MS - MANILA_OFFSET_MS
