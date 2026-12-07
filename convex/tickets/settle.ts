import { paginationOptsValidator } from 'convex/server'
import { v } from 'convex/values'
import { GAMES, betPrize, type BetType, type GameConfig } from '../../src/lib/games'
import { internal } from '../_generated/api'
import type { Doc, Id } from '../_generated/dataModel'
import { internalMutation, type MutationCtx } from '../_generated/server'
import { gameIdSchema } from '../games/d'
import { getGameByGameId } from '../games/helpers'
import { post } from '../ledger/post'
import { findUserWallet, getPartnerWallets } from '../ledger/wallets'
import { notify } from '../notifications/helpers'
import { RESULT_GAME_IDS } from './d'
import { findDrawResult } from './results'

/** Tickets one settlement transaction handles; the rest continue in a fresh one. */
export const SETTLE_BATCH = 50

const SETTLER = 'system:settlement'

type PrizeRules = Pick<GameConfig, 'payout' | 'secondary'>

/**
 * What a ticket won against a draw — the same rules the board plays by
 * (`calcPrize` in `src/Tickets.btsx`):
 *
 * - A six-number jackpot ticket pays the draw's jackpot on 6 hits, and the
 *   game's fixed lower tiers on 5, 4 or 3.
 * - A pick bet (1–5 numbers) wins only when every number it holds is drawn,
 *   and pays its stake times the game's multiplier for that size.
 */
export function ticketPrize(
  ticket: Pick<Doc<'tickets'>, 'betType' | 'numbers' | 'cost'>,
  drawn: readonly number[],
  rules: PrizeRules,
  jackpot: number
): { hits: number; prize: number } {
  const drawnSet = new Set(drawn)
  const hits = ticket.numbers.filter((n) => drawnSet.has(n)).length
  if (ticket.betType === 6) {
    if (hits === 6) return { hits, prize: jackpot }
    if (hits >= 3) return { hits, prize: rules.secondary[hits as 3 | 4 | 5] }
    return { hits, prize: 0 }
  }
  const won = hits === ticket.betType
  return { hits, prize: won ? betPrize(rules as GameConfig, ticket.betType as BetType, jackpot, ticket.cost) : 0 }
}

/** The ticket-side game a stored PCSO result settles, or null for a digit game nobody can bet on. */
export const ticketGameForResult = (game: Doc<'historicalResults'>['game']) =>
  (RESULT_GAME_IDS as Record<string, Doc<'tickets'>['game']>)[game] ?? null

async function loadDraw(ctx: MutationCtx, game: Doc<'tickets'>['game'], drawDate: string) {
  const result = await findDrawResult(ctx, game, drawDate)
  if (!result?.numbers) return null

  const row = await getGameByGameId(ctx, game)
  const rules: PrizeRules = {
    payout: row?.payout ? toPayout(row.payout) : GAMES[game].payout,
    secondary: row?.secondary ? toSecondary(row.secondary) : GAMES[game].secondary
  }
  // The jackpot paid is the one PCSO posted for this draw, in whole credits.
  return { resultId: result._id, numbers: result.numbers, rules, jackpot: Math.round(result.jackpotCents / 100) }
}

/**
 * Settle a draw in batches. Each ticket's stake capture and any float-funded
 * prize are one posting, keyed by ticket so retries never pay twice.
 */
export const settleDraw = internalMutation({
  args: {
    game: gameIdSchema,
    drawDate: v.string(),
    paginationOpts: v.optional(paginationOptsValidator)
  },
  returns: v.object({ settled: v.number(), won: v.number(), skipped: v.number(), done: v.boolean() }),
  handler: async (ctx, { game, drawDate, paginationOpts }) => {
    const draw = await loadDraw(ctx, game, drawDate)
    if (!draw) return { settled: 0, won: 0, skipped: 0, done: true }

    const page = await ctx.db
      .query('tickets')
      .withIndex('by_game_and_drawDate_and_status', (q) =>
        q.eq('game', game).eq('drawDate', drawDate).eq('status', 'pending')
      )
      .paginate(paginationOpts ?? { numItems: SETTLE_BATCH, cursor: null })

    // Pending tickets qualify even when their wallets delay settlement.
    for (const userId of new Set(page.page.map((ticket) => ticket.userId))) {
      const receipt = await ctx.db
        .query('drawResultNotifications')
        .withIndex('by_resultId_and_userId', (q) => q.eq('resultId', draw.resultId).eq('userId', userId))
        .unique()
      if (receipt) continue

      await notify(ctx, {
        userId,
        kind: 'draw-result',
        accountId: null,
        accountName: '',
        draw: { game, drawDate, numbers: draw.numbers }
      })
      await ctx.db.insert('drawResultNotifications', { resultId: draw.resultId, userId })
    }

    const counts = await settleTickets(ctx, page.page, game, drawDate, draw)
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.tickets.settle.settleDraw, {
        game,
        drawDate,
        paginationOpts: { numItems: SETTLE_BATCH, cursor: page.continueCursor }
      })
    }
    return { ...counts, done: page.isDone }
  }
})

/** Retry known unfunded winners when their banker claims a top-up or the float is thawed. */
export const retryFloatSettlements = internalMutation({
  args: { accountId: v.id('accounts'), paginationOpts: v.optional(paginationOptsValidator) },
  returns: v.null(),
  handler: async (ctx, { accountId, paginationOpts }) => {
    const page = await ctx.db
      .query('tickets')
      .withIndex('by_accountId_and_awaitingFloat', (q) => q.eq('accountId', accountId).eq('awaitingFloat', true))
      .paginate(paginationOpts ?? { numItems: SETTLE_BATCH, cursor: null })

    const groups = new Map<string, { game: Doc<'tickets'>['game']; drawDate: string; tickets: Doc<'tickets'>[] }>()
    for (const ticket of page.page) {
      const { game, drawDate } = ticket
      if (!drawDate || ticket.status !== 'pending') continue
      const key = `${game}:${drawDate}`
      const group = groups.get(key) ?? { game, drawDate, tickets: [] }
      group.tickets.push(ticket)
      groups.set(key, group)
    }
    for (const { game, drawDate, tickets } of groups.values()) {
      const draw = await loadDraw(ctx, game, drawDate)
      if (draw) await settleTickets(ctx, tickets, game, drawDate, draw)
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.tickets.settle.retryFloatSettlements, {
        accountId,
        paginationOpts: { numItems: SETTLE_BATCH, cursor: page.continueCursor }
      })
    }
    return null
  }
})

async function settleTickets(
  ctx: MutationCtx,
  tickets: Doc<'tickets'>[],
  game: Doc<'tickets'>['game'],
  drawDate: string,
  draw: NonNullable<Awaited<ReturnType<typeof loadDraw>>>
) {
  let settled = 0, won = 0, skipped = 0
  const now = Date.now()
  // Wins in this batch, per player per house: one notification each, not one per ticket.
  const winnings = new Map<string, { userId: Id<'users'>; accountId: Id<'accounts'>; tickets: number; amount: number }>()
  for (const ticket of tickets) {
    const wallet = await findUserWallet(ctx, ticket.accountId, ticket.userId)
    const { float, earnings } = await getPartnerWallets(ctx, ticket.accountId)
    if (!wallet || wallet.status !== 'active' || earnings.status !== 'active' || wallet.held < ticket.cost) {
      console.warn(`Settlement skipped ticket ${ticket._id}: its wallet is missing, frozen or short of the held stake.`)
      skipped++
      continue
    }

    const { hits, prize } = ticketPrize(ticket, draw.numbers, draw.rules, draw.jackpot)
    if (prize > 0 && (float.status !== 'active' || float.available - prize < (float.floor ?? 0))) {
      if (!ticket.awaitingFloat) await ctx.db.patch('tickets', ticket._id, { awaitingFloat: true })
      console.warn(`Settlement skipped ticket ${ticket._id}: banker float is frozen or cannot cover the prize.`)
      skipped++
      continue
    }

    await post(ctx, {
      kind: 'ticketCapture',
      idempotencyKey: `ticket-settle:${ticket._id}`,
      actorTokenIdentifier: SETTLER,
      accountId: ticket.accountId,
      ref: null,
      memo: `${game} · ${drawDate} · ${prize > 0 ? `won ${prize.toLocaleString('en-US')}` : 'lost'}`,
      legs: [
        { walletId: wallet._id, bucket: 'held', amount: -ticket.cost },
        { walletId: earnings._id, bucket: 'available', amount: ticket.cost },
        ...(prize > 0
          ? [
              { walletId: float._id, bucket: 'available' as const, amount: -prize },
              { walletId: wallet._id, bucket: 'available' as const, amount: prize }
            ]
          : [])
      ]
    })
    await ctx.db.patch(ticket._id, {
      status: prize > 0 ? 'won' : 'lost',
      hits,
      awaitingFloat: undefined,
      ...(prize > 0 ? { prizeWon: prize } : {}),
      settledAt: now
    })
    settled++
    if (prize > 0) {
      won++
      const key = `${ticket.userId}:${ticket.accountId}`
      const entry = winnings.get(key) ?? { userId: ticket.userId, accountId: ticket.accountId, tickets: 0, amount: 0 }
      entry.tickets += 1
      entry.amount += prize
      winnings.set(key, entry)
    }
  }

  for (const { userId, accountId, tickets, amount } of winnings.values()) {
    await notify(ctx, {
      userId,
      kind: 'ticket-won',
      accountId,
      accountName: (await ctx.db.get(accountId))?.name ?? 'your banker',
      amount,
      draw: { game, drawDate, tickets }
    })
  }

  if (settled || skipped) console.log(`Settled ${game} ${drawDate}: ${settled} tickets (${won} won), ${skipped} skipped`)
  return { settled, won, skipped }
}

// The stored rows name their keys `pickN` / `matchN`; the prize rules use numbers.
const toPayout = (p: Doc<'games'>['payout']): GameConfig['payout'] => ({ 1: p.pick1, 2: p.pick2, 3: p.pick3, 4: p.pick4, 5: p.pick5 })
const toSecondary = (s: Doc<'games'>['secondary']): GameConfig['secondary'] => ({ 3: s.match3, 4: s.match4, 5: s.match5 })

/** Schedule settlement of each draw, ignoring results nobody can bet on. */
export async function scheduleSettlements(
  ctx: Pick<MutationCtx, 'scheduler'>,
  draws: Iterable<{ game: Doc<'historicalResults'>['game']; date: string }>
) {
  const seen = new Set<string>()
  for (const { game, date } of draws) {
    const ticketGame = ticketGameForResult(game)
    const key = `${ticketGame}:${date}`
    if (!ticketGame || seen.has(key)) continue
    seen.add(key)
    await ctx.scheduler.runAfter(0, internal.tickets.settle.settleDraw, { game: ticketGame, drawDate: date })
  }
}
