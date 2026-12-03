import { paginationOptsValidator, paginationResultValidator } from 'convex/server'
import { ConvexError, v } from 'convex/values'
import { canUseAccount } from '../../src/lib/accounts/accounts'
import { GAMES } from '../../src/lib/games'
import type { Doc, Id } from '../_generated/dataModel'
import { query, type QueryCtx } from '../_generated/server'
import { betTypeSchema, gameIdSchema } from '../games/d'
import { getGameByGameId, requireStaffIdentity } from '../games/helpers'
import { createPlayerDisplayReader, getUserByTokenIdentifier, playerDisplayFields } from '../users/q'
import {
  ASGARD_RESULT_WINNERS_LIMIT,
  ASGARD_RESULTS_PER_GAME,
  DRAW_TIME,
  HOUSE_TICKETS_LIMIT,
  MY_TICKET_HOUSES_LIMIT,
  MY_TICKETS_LIMIT,
  RECENT_RESULTS_LIMIT,
  RESULT_GAME_IDS,
  RESULT_WINNING_NUMBERS_LIMIT,
  nextDrawDate,
  ticketStatusSchema
} from './d'
import { createDrawNumbersReader } from './results'
import { readDrawSales } from './sales'

const drawSalesFields = {
  /** Null while older tickets for this draw are being counted. */
  tickets: v.union(v.number(), v.null()),
  sales: v.union(v.number(), v.null())
}

async function readBankerHouseIds(ctx: QueryCtx, tokenIdentifier: string) {
  const accountIds: Id<'accounts'>[] = []
  for await (const account of ctx.db
    .query('accounts')
    .withIndex('by_primaryContact_tokenIdentifier', (q) => q.eq('primaryContact.tokenIdentifier', tokenIdentifier))) {
    if (canUseAccount(account.status)) accountIds.push(account._id)
  }
  return accountIds
}

const RESULT_WINNERS_READ_LIMIT = 1_000
const RECENT_WINNERS_LIMIT = 5

const myTicketValidator = v.object({
  ticketId: v.id('tickets'),
  accountId: v.id('accounts'),
  game: gameIdSchema,
  betType: betTypeSchema,
  numbers: v.array(v.number()),
  cost: v.number(),
  status: ticketStatusSchema,
  hits: v.number(),
  prizeWon: v.union(v.number(), v.null()),
  /** `null` for a ticket bought before draws were recorded on tickets. */
  drawDate: v.union(v.string(), v.null()),
  drawTime: v.union(v.string(), v.null()),
  drawnNumbers: v.optional(v.union(v.array(v.number()), v.null())),
  createdAt: v.number()
})

const toMyTicket = (row: Doc<'tickets'>) => ({
  ticketId: row._id,
  accountId: row.accountId,
  game: row.game,
  betType: row.betType,
  numbers: row.numbers,
  cost: row.cost,
  status: row.status,
  hits: row.hits,
  prizeWon: row.prizeWon ?? null,
  drawDate: row.drawDate ?? null,
  drawTime: row.drawTime ?? null,
  createdAt: row.createdAt
})

/**
 * The caller's own tickets, newest purchase first, or their settled tickets
 * in draw order when requested. Both lists are capped.
 */
export const mine = query({
  args: { limit: v.optional(v.number()), drawn: v.optional(v.boolean()) },
  returns: v.array(myTicketValidator),
  handler: async (ctx, { limit, drawn }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    // A brand-new sign-in reads its tickets before its users row exists.
    const user = await getUserByTokenIdentifier(ctx, identity.tokenIdentifier)
    if (!user) return []

    const take = Math.min(Math.max(Math.floor(limit ?? MY_TICKETS_LIMIT), 1), MY_TICKETS_LIMIT)
    let rows: Doc<'tickets'>[]
    if (drawn) {
      const [won, lost] = await Promise.all((['won', 'lost'] as const).map((status) =>
        ctx.db
          .query('tickets')
          .withIndex('by_userId_and_status_and_drawDate', (q) => q.eq('userId', user._id).eq('status', status))
          .order('desc')
          .take(take)
      ))
      rows = [...won, ...lost]
        .sort((a, b) => (b.drawDate ?? '').localeCompare(a.drawDate ?? '') || b._creationTime - a._creationTime)
        .slice(0, take)
    } else {
      rows = await ctx.db
        .query('tickets')
        .withIndex('by_userId_and_createdAt', (q) => q.eq('userId', user._id))
        .order('desc')
        .take(take)
    }

    const readDrawnNumbers = createDrawNumbersReader(ctx)

    return await Promise.all(rows.map(async (row) => ({
      ...toMyTicket(row),
      ...(drawn ? { drawnNumbers: await readDrawnNumbers(row) } : {})
    })))
  }
})

/** The caller's complete ticket history for one game, newest purchase first. */
export const activity = query({
  args: { game: gameIdSchema, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(myTicketValidator.extend({ drawnNumbers: v.union(v.array(v.number()), v.null()) })),
  handler: async (ctx, { game, paginationOpts }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')
    const { numItems } = paginationOpts
    if (!Number.isInteger(numItems) || numItems < 1 || numItems > MY_TICKETS_LIMIT) {
      throw new ConvexError('Invalid ticket page size.')
    }

    const user = await getUserByTokenIdentifier(ctx, identity.tokenIdentifier)
    if (!user) return { page: [], isDone: true, continueCursor: '' }

    const result = await ctx.db
      .query('tickets')
      .withIndex('by_userId_and_game_and_createdAt', (q) => q.eq('userId', user._id).eq('game', game))
      .order('desc')
      .paginate(paginationOpts)

    const readDrawnNumbers = createDrawNumbersReader(ctx)
    const page = await Promise.all(result.page.map(async (row) => ({
      ...toMyTicket(row),
      drawnNumbers: row.status === 'pending' ? null : await readDrawnNumbers(row)
    })))
    return { ...result, page }
  }
})

/** The newest winning tickets at the caller’s confirmed and active houses. */
export const recentWinners = query({
  args: {},
  returns: v.array(v.object({
    ticketId: v.id('tickets'),
    ...playerDisplayFields,
    game: gameIdSchema,
    numbers: v.array(v.number()),
    cost: v.number(),
    prizeWon: v.union(v.number(), v.null()),
    drawnNumbers: v.union(v.array(v.number()), v.null()),
    drawDate: v.union(v.string(), v.null()),
    drawTime: v.union(v.string(), v.null())
  })),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    const houseIds = await readBankerHouseIds(ctx, identity.tokenIdentifier)
    const winners: Doc<'tickets'>[] = []
    for (const accountId of houseIds) {
      // A ticket beyond the first five at its own house cannot be in the overall five.
      winners.push(...await ctx.db
        .query('tickets')
        .withIndex('by_accountId_and_status_and_drawDate', (q) => q.eq('accountId', accountId).eq('status', 'won'))
        .order('desc')
        .take(RECENT_WINNERS_LIMIT))
    }

    const readPlayer = createPlayerDisplayReader(ctx)
    const readDrawnNumbers = createDrawNumbersReader(ctx)
    return await Promise.all(winners
      .sort((a, b) => (b.drawDate ?? '').localeCompare(a.drawDate ?? '') || b._creationTime - a._creationTime)
      .slice(0, RECENT_WINNERS_LIMIT)
      .map(async (ticket) => ({
        ticketId: ticket._id,
        ...await readPlayer(ticket.userId),
        game: ticket.game,
        numbers: ticket.numbers,
        cost: ticket.cost,
        prizeWon: ticket.prizeWon ?? null,
        drawnNumbers: await readDrawnNumbers(ticket),
        drawDate: ticket.drawDate ?? null,
        drawTime: ticket.drawTime ?? null
      })))
  }
})

/**
 * The newest tickets placed at every house the caller is the linked contact
 * of, each with the player who bought it. Matched on the identity's token like
 * `accounts.q.myPlayers`, so a stranger gets an empty list rather than anyone's
 * book, and like it only a usable house is listed.
 *
 * The `returns` validator is the privacy boundary: a banker sees a player's
 * display name and picture, never their email, phone or sign-in identifiers.
 */
export const atMyHouses = query({
  args: {},
  returns: v.array(
    v.object({
      accountId: v.id('accounts'),
      name: v.string(),
      /** True when the house holds more tickets than the list carries. */
      truncated: v.boolean(),
      tickets: v.array(
        v.object({
          ticketId: v.id('tickets'),
          userId: v.id('users'),
          ...playerDisplayFields,
          game: gameIdSchema,
          betType: betTypeSchema,
          numbers: v.array(v.number()),
          cost: v.number(),
          status: ticketStatusSchema,
          hits: v.number(),
          prizeWon: v.union(v.number(), v.null()),
          drawDate: v.union(v.string(), v.null()),
          drawTime: v.union(v.string(), v.null()),
          createdAt: v.number()
        })
      )
    })
  ),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    const accounts = await ctx.db
      .query('accounts')
      .withIndex('by_primaryContact_tokenIdentifier', (q) =>
        q.eq('primaryContact.tokenIdentifier', identity.tokenIdentifier)
      )
      .take(MY_TICKET_HOUSES_LIMIT)

    const readPlayer = createPlayerDisplayReader(ctx)

    const houses = []
    for (const account of accounts) {
      if (!canUseAccount(account.status)) continue

      const rows = await ctx.db
        .query('tickets')
        .withIndex('by_accountId_and_createdAt', (q) => q.eq('accountId', account._id))
        .order('desc')
        .take(HOUSE_TICKETS_LIMIT + 1)

      const tickets = []
      for (const row of rows.slice(0, HOUSE_TICKETS_LIMIT)) {
        tickets.push({
          ticketId: row._id,
          userId: row.userId,
          ...await readPlayer(row.userId),
          game: row.game,
          betType: row.betType,
          numbers: row.numbers,
          cost: row.cost,
          status: row.status,
          hits: row.hits,
          prizeWon: row.prizeWon ?? null,
          drawDate: row.drawDate ?? null,
          drawTime: row.drawTime ?? null,
          createdAt: row.createdAt
        })
      }

      houses.push({
        accountId: account._id,
        name: account.name,
        truncated: rows.length > HOUSE_TICKETS_LIMIT,
        tickets
      })
    }

    return houses.sort((a, b) => a.name.localeCompare(b.name))
  }
})

/**
 * The most recent draw results of the games tickets are sold on, each with
 * what the caller's houses held against it: how many tickets were entered,
 * how many won, and what they paid.
 *
 * The results themselves are public (`resultsImport.list` serves them to
 * anyone); the ticket figures come only from houses the caller is the linked
 * contact of, matched on the identity's token like `atMyHouses`. Someone who
 * fronts no house sees the results with nothing against them.
 */
export const recentResults = query({
  args: {},
  returns: v.array(
    v.object({
      drawId: v.string(),
      game: gameIdSchema,
      date: v.string(),
      time: v.union(v.string(), v.null()),
      /** The drawn numbers, or `null` for a result imported without them. */
      numbers: v.union(v.array(v.number()), v.null()),
      ...drawSalesFields,
      /** How many of those won. */
      winners: v.number(),
      /** The numbers on the winning tickets, one array each; capped, so it can be shorter than `winners`. */
      winningNumbers: v.array(v.array(v.number())),
      /** What those winners were paid, in whole credits. */
      payout: v.number(),
      /** `none`: no tickets. `pending`: some still unsettled. `settled`: all won or lost. */
      status: v.union(v.literal('none'), v.literal('pending'), v.literal('settled')),
      /** True when more winners exist than were read for winners and payout. */
      partial: v.boolean()
    })
  ),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    // The newest of each game, merged: the index orders one game at a time.
    const newest = []
    for (const [resultGame, game] of Object.entries(RESULT_GAME_IDS) as [
      keyof typeof RESULT_GAME_IDS,
      (typeof RESULT_GAME_IDS)[keyof typeof RESULT_GAME_IDS]
    ][]) {
      const rows = await ctx.db
        .query('historicalResults')
        .withIndex('by_game_and_date', (q) => q.eq('game', resultGame))
        .order('desc')
        .take(RECENT_RESULTS_LIMIT)
      for (const row of rows) newest.push({ row, game })
    }
    newest.sort((a, b) => b.row.date.localeCompare(a.row.date) || a.game.localeCompare(b.game))

    const houseIds = await readBankerHouseIds(ctx, identity.tokenIdentifier)

    const results = []
    for (const { row, game } of newest.slice(0, RECENT_RESULTS_LIMIT)) {
      const totals = await readDrawSales(ctx, houseIds, game, row.date)
      let winners = 0
      const winningNumbers: number[][] = []
      let payout = 0
      let pending = false
      let partial = false

      if (totals?.tickets !== 0) {
        for (const accountId of houseIds) {
          const byStatus = (status: 'pending' | 'won') => ctx.db
            .query('tickets')
            .withIndex('by_accountId_and_game_and_drawDate_and_status', (q) =>
              q.eq('accountId', accountId).eq('game', game).eq('drawDate', row.date).eq('status', status)
            )
          if (!pending) pending = (await byStatus('pending').first()) !== null
          const winnersRemaining = RESULT_WINNERS_READ_LIMIT - winners
          const won = await byStatus('won').take(winnersRemaining + 1)
          if (won.length > winnersRemaining) partial = true

          for (const ticket of won.slice(0, winnersRemaining)) {
            winners += 1
            if (winningNumbers.length < RESULT_WINNING_NUMBERS_LIMIT) winningNumbers.push(ticket.numbers)
            payout += ticket.prizeWon ?? 0
          }
        }
      }

      results.push({
        drawId: row.drawId,
        game,
        date: row.date,
        time: row.time,
        numbers: row.numbers,
        tickets: totals?.tickets ?? null,
        sales: totals?.sales ?? null,
        winners,
        winningNumbers,
        payout,
        status: totals?.tickets === 0 ? ('none' as const) : pending ? ('pending' as const) : ('settled' as const),
        partial
      })
    }

    return results
  }
})

/**
 * The next draw of every game on sale, soonest first, each with what the
 * caller's houses have sold into it so far. The draw a ticket bought right now
 * would be entered in is the one listed, because both come from `nextDrawDate`.
 *
 * `now` is an argument because a query must not read the clock: it is not
 * rerun when time passes, so a draw would stay "upcoming" after it was held.
 * The client sends the current hour. Draws are held on the hour, so that is
 * exact, and it changes rarely enough to keep the subscription stable.
 */
export const upcomingDraws = query({
  args: { now: v.number() },
  returns: v.array(
    v.object({
      game: gameIdSchema,
      drawDate: v.string(),
      drawTime: v.string(),
      ...drawSalesFields
    })
  ),
  handler: async (ctx, { now }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')
    if (!Number.isFinite(now)) throw new ConvexError('This request is malformed. Reload and try again.')

    const houseIds = await readBankerHouseIds(ctx, identity.tokenIdentifier)

    const draws = []
    for (const game of Object.values(RESULT_GAME_IDS)) {
      // The same reading `buy` makes: an unseeded table plays as the static
      // config, and a game switched off sells into no draw.
      const row = await getGameByGameId(ctx, game)
      if (row?.enabled === false) continue
      const drawDate = nextDrawDate(row?.drawDays ?? GAMES[game].drawDays, now)
      if (drawDate === null) continue

      const totals = await readDrawSales(ctx, houseIds, game, drawDate)
      draws.push({ game, drawDate, drawTime: DRAW_TIME, tickets: totals?.tickets ?? null, sales: totals?.sales ?? null })
    }

    return draws.sort((a, b) => a.drawDate.localeCompare(b.drawDate) || a.game.localeCompare(b.game))
  }
})

const GAMES_LIMIT = Object.keys(GAMES).length

/**
 * The console's results: for every game on sale, its most recent draws, each
 * with the tickets that won it across every house — whose numbers they were,
 * which banker held them, and what they paid. Staff only.
 */
export const resultsForAsgard = query({
  args: {},
  returns: v.array(
    v.object({
      game: gameIdSchema,
      name: v.string(),
      draws: v.array(
        v.object({
          drawId: v.string(),
          date: v.string(),
          /** The drawn numbers, or `null` for a result imported without them. */
          numbers: v.union(v.array(v.number()), v.null()),
          /** Winning tickets on this draw, across every house. */
          winners: v.number(),
          /** What those winners were paid in all, in whole credits. */
          payout: v.number(),
          tickets: v.array(
            v.object({
              ticketId: v.id('tickets'),
              numbers: v.array(v.number()),
              banker: v.string(),
              prize: v.number()
            })
          ),
          /** True when there were more winners than were read. */
          partial: v.boolean()
        })
      )
    })
  ),
  handler: async (ctx) => {
    await requireStaffIdentity(ctx)

    const games = (await ctx.db.query('games').withIndex('by_order').take(GAMES_LIMIT)).filter((game) => game.enabled)
    const resultGameOf = Object.fromEntries(
      Object.entries(RESULT_GAME_IDS).map(([resultGame, game]) => [game, resultGame])
    ) as Record<Doc<'games'>['gameId'], keyof typeof RESULT_GAME_IDS>

    const bankers = new Map<Id<'accounts'>, string>()
    const bankerName = async (accountId: Id<'accounts'>) => {
      let name = bankers.get(accountId)
      if (name === undefined) {
        name = (await ctx.db.get(accountId))?.name ?? 'Unknown banker'
        bankers.set(accountId, name)
      }
      return name
    }

    const results = []
    for (const game of games) {
      const rows = await ctx.db
        .query('historicalResults')
        .withIndex('by_game_and_date', (q) => q.eq('game', resultGameOf[game.gameId]))
        .order('desc')
        .take(ASGARD_RESULTS_PER_GAME)

      const draws = []
      for (const row of rows) {
        const won = await ctx.db
          .query('tickets')
          .withIndex('by_game_and_drawDate_and_status', (q) =>
            q.eq('game', game.gameId).eq('drawDate', row.date).eq('status', 'won')
          )
          .take(ASGARD_RESULT_WINNERS_LIMIT + 1)
        const counted = won.slice(0, ASGARD_RESULT_WINNERS_LIMIT)

        const tickets = []
        for (const ticket of counted) {
          tickets.push({
            ticketId: ticket._id,
            numbers: ticket.numbers,
            banker: await bankerName(ticket.accountId),
            prize: ticket.prizeWon ?? 0
          })
        }
        // Biggest prize first, the way a winners list is read.
        tickets.sort((a, b) => b.prize - a.prize || a.banker.localeCompare(b.banker))

        draws.push({
          drawId: row.drawId,
          date: row.date,
          numbers: row.numbers,
          winners: tickets.length,
          payout: tickets.reduce((sum, ticket) => sum + ticket.prize, 0),
          tickets,
          partial: won.length > ASGARD_RESULT_WINNERS_LIMIT
        })
      }

      results.push({ game: game.gameId, name: game.name, draws })
    }

    return results
  }
})
