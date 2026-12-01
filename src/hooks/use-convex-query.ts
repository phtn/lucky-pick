import { type FunctionArgs, type FunctionReference, type FunctionReturnType, getFunctionName } from 'convex/server'
import { useEffect, useState, useSyncExternalStore } from 'octane'
import { convexClient, getConvexAuthState, subscribeToConvexAuthState } from '@/lib/convex-client'
import { toSubscriptionKey } from './subscription-key'

interface Delivery<Query extends FunctionReference<'query'>> {
  subscriptionKey: string
  value: FunctionReturnType<Query> | undefined
  error?: Error
}

/**
 * Live read of a Convex query. Returns undefined until the first value, and
 * retains that value if an update fails. A new subscription starts without data.
 */
export function useConvexQuery<Query extends FunctionReference<'query'>>(
  reference: Query,
  args: FunctionArgs<Query>,
  options?: { enabled?: boolean }
): FunctionReturnType<Query> | undefined {
  return useConvexQueryState(reference, args, options).value
}

/** Live query with the same value semantics and an explicit error and retry. */
export function useConvexQueryState<Query extends FunctionReference<'query'>>(
  reference: Query,
  args: FunctionArgs<Query>,
  options?: { enabled?: boolean }
) {
  const [delivery, setDelivery] = useState<Delivery<Query> | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const { isAuthenticated, userId } = useSyncExternalStore(subscribeToConvexAuthState, getConvexAuthState, getConvexAuthState)
  const enabled = options?.enabled !== false
  const subscriptionKey = JSON.stringify([getFunctionName(reference), toSubscriptionKey(args), userId, attempt])

  useEffect(() => {
    if (!convexClient || !isAuthenticated || !enabled) return undefined

    let active = true
    const unsubscribe = convexClient.onUpdate(
      reference,
      args,
      (value) => {
        if (active) setDelivery({ subscriptionKey, value })
      },
      (error) => {
        if (!active) return
        console.error('Convex query failed', error)
        setDelivery((previous) => ({
          subscriptionKey,
          value: previous?.subscriptionKey === subscriptionKey ? previous.value : undefined,
          error
        }))
      }
    )
    return () => {
      active = false
      unsubscribe()
      setDelivery(undefined)
    }
    // Key on function name and serialized args so fresh proxies and equal args do not re-subscribe.
  }, [subscriptionKey, isAuthenticated, enabled])

  // Check the identity and query before returning a delivery. Effect cleanup happens after render.
  const current = isAuthenticated && enabled && delivery?.subscriptionKey === subscriptionKey ? delivery : undefined
  return { value: current?.value, error: current?.error, retry: () => setAttempt((value) => value + 1) }
}
