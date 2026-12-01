import type { Doc, Id } from '../_generated/dataModel'
import type { MutationCtx, QueryCtx } from '../_generated/server'

type Draw = Pick<Doc<'drawSales'>, 'accountId' | 'game' | 'drawDate'>
type Sales = Pick<Doc<'drawSales'>, 'tickets' | 'sales'>

const findDrawSales = (ctx: QueryCtx, { accountId, game, drawDate }: Draw) =>
  ctx.db
    .query('drawSales')
    .withIndex('by_accountId_and_game_and_drawDate', (q) =>
      q.eq('accountId', accountId).eq('game', game).eq('drawDate', drawDate)
    )
    .unique()

export async function addDrawSales(ctx: MutationCtx, draw: Draw, { tickets, sales }: Sales) {
  const existing = await findDrawSales(ctx, draw)
  if (existing) {
    await ctx.db.patch(existing._id, { tickets: existing.tickets + tickets, sales: existing.sales + sales })
  } else {
    await ctx.db.insert('drawSales', { ...draw, tickets, sales })
  }
}

/** Cover small legacy tails during backfill without publishing a lower bound. */
const LEGACY_READ_LIMIT = 500

export async function readDrawSales(
  ctx: QueryCtx,
  accountIds: readonly Id<'accounts'>[],
  game: Draw['game'],
  drawDate: string
): Promise<Sales | null> {
  let tickets = 0
  let sales = 0
  let legacyRemaining = LEGACY_READ_LIMIT

  for (const accountId of accountIds) {
    const counted = await findDrawSales(ctx, { accountId, game, drawDate })
    const legacy = await ctx.db
      .query('tickets')
      .withIndex('by_accountId_and_game_and_drawDate_and_salesCounted', (q) =>
        q.eq('accountId', accountId).eq('game', game).eq('drawDate', drawDate).eq('salesCounted', undefined)
      )
      .take(legacyRemaining + 1)
    if (legacy.length > legacyRemaining) return null

    legacyRemaining -= legacy.length
    tickets += (counted?.tickets ?? 0) + legacy.length
    sales += counted?.sales ?? 0
    for (const ticket of legacy) sales += ticket.cost
  }

  return { tickets, sales }
}
