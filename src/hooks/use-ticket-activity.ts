import type { PaginationStatus } from 'convex/browser'
import type { FunctionReturnType } from 'convex/server'
import { useEffect, useState, useSyncExternalStore } from 'octane'
import { convexClient, getConvexAuthState, subscribeToConvexAuthState } from '@/lib/convex-client'
import type { GameId } from '@/lib/games'
import { api } from '../../convex/_generated/api'

export type ActivityTicket = FunctionReturnType<typeof api.tickets.q.activity>['page'][number]

const PAGE_SIZE = 50

interface ActivityResult {
  results: ActivityTicket[]
  status: PaginationStatus
  loadMore: (count: number) => boolean
}

interface Delivery {
  key: string
  result?: ActivityResult
  error?: Error
}

export function useTicketActivity(game: GameId) {
  const { isAuthenticated, isLoading, userId } = useSyncExternalStore(subscribeToConvexAuthState, getConvexAuthState, getConvexAuthState)
  const [delivery, setDelivery] = useState<Delivery>()
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([userId, game, attempt])

  useEffect(() => {
    if (!convexClient || !isAuthenticated) return

    return convexClient.onPaginatedUpdate_experimental(
      api.tickets.q.activity,
      { game, paginationOpts: { cursor: null, numItems: PAGE_SIZE } },
      { initialNumItems: PAGE_SIZE },
      // The SDK callback delivers the accumulated results, despite its page-shaped type.
      (value) => setDelivery({ key, result: value as unknown as ActivityResult }),
      (error) => setDelivery((previous) => ({ key, result: previous?.key === key ? previous.result : undefined, error }))
    )
  }, [game, isAuthenticated, key])

  const current = isAuthenticated && delivery?.key === key ? delivery : undefined
  const result = current?.result
  return {
    tickets: result?.status === 'LoadingFirstPage' ? undefined : result?.results,
    hasError: Boolean(current?.error) || (!isAuthenticated && !isLoading),
    canLoadMore: result?.status === 'CanLoadMore' && !current?.error,
    isLoadingMore: result?.status === 'LoadingMore' && !current?.error,
    loadMore: () => result?.loadMore(PAGE_SIZE),
    retry: () => setAttempt((value) => value + 1)
  }
}
