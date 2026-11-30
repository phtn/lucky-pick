import { useEffect, useState } from 'octane'
import { api } from '@@/convex/_generated/api'
import { useConvexQuery } from './use-convex-query'

const HOUR_MS = 3_600_000
const readHour = () => Math.floor(Date.now() / HOUR_MS) * HOUR_MS

export function useUpcomingDraws(enabled: boolean) {
  const [hour, setHour] = useState(readHour)

  useEffect(() => {
    if (!enabled) return
    // The draw cutoff is on the hour, so the query can reuse its arguments within the hour.
    const timer = setInterval(() => setHour(readHour()), 60_000)
    return () => clearInterval(timer)
  }, [enabled])

  const draws = useConvexQuery(api.tickets.q.upcomingDraws, { now: hour }, { enabled })
  return { draws, hour }
}
