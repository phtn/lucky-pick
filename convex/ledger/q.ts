import { paginationOptsValidator, paginationResultValidator } from 'convex/server'
import { ConvexError, v } from 'convex/values'
import { canUseAccount } from '../../src/lib/accounts/accounts'
import { DAY_MS, MANILA_OFFSET_MS, startOfManilaDay } from '../../src/lib/tickets/manila-time'
import type { Doc, Id } from '../_generated/dataModel'
import type { QueryCtx } from '../_generated/server'
import { query } from '../_generated/server'
import { getAccountBySlug, requireAccountManager } from '../accounts/helpers'
import { isPlatformStaff } from '../lib/auth'
import schema from '../schema'
import { createPlayerDisplayReader, getUserByTokenIdentifier, playerDisplayFields } from '../users/q'
import { ledgerKindSchema, MY_HISTORY_LIMIT, walletBucketSchema } from './d'
import { MAX_LEDGER_LEGS } from './post'
import { allocatableFloat, findPartnerWallets, findUserWallet } from './wallets'

/** Staff read any account; everyone else must manage the one they are asking about. */
const requireAccountReader = async (ctx: QueryCtx, accountId: Id<'accounts'>) => {
  const identity = await ctx.auth.getUserIdentity()
  if (!identity || !isPlatformStaff(identity)) await requireAccountManager(ctx, accountId)
}

/** How much of a float's life one read returns. */
const FLOAT_HISTORY_LIMIT = 50

/** A single ledger leg with the transaction's display fields. */
const historyEntryValidator = v.object({
  _id: v.id('ledgerEntries'),
  amount: v.number(),
  balanceAfter: v.number(),
  bucket: walletBucketSchema,
  createdAt: v.number(),
  kind: ledgerKindSchema,
  memo: v.union(v.string(), v.null())
})

const walletMovementValidator = historyEntryValidator.omit('_id', 'bucket').extend({ _id: v.id('ledgerTransactions') })
type WalletMovement = typeof walletMovementValidator.type
type HistoryEntry = typeof historyEntryValidator.type
type TransactionHeader = Pick<HistoryEntry, 'kind' | 'memo'>

const historyEntry = (entry: Doc<'ledgerEntries'>, header: TransactionHeader): HistoryEntry => ({
  _id: entry._id,
  amount: entry.amount,
  balanceAfter: entry.balanceAfter,
  bucket: entry.bucket,
  createdAt: entry.createdAt,
  kind: header.kind,
  memo: header.memo
})

/**
 * Joins each entry to the kind and memo of its transaction, keeping the order.
 *
 * One `get` per distinct transaction, bounded by the number of entries: entries
 * of one transaction share a header, so this is at most that many reads and
 * usually fewer.
 */
const withTransactionHeaders = async (ctx: QueryCtx, entries: Doc<'ledgerEntries'>[]) => {
  const headers = new Map<string, TransactionHeader>()
  for (const entry of entries) {
    if (headers.has(entry.txnId)) continue
    const txn = await ctx.db.get('ledgerTransactions', entry.txnId)
    // A transaction is immutable and never deleted, so this is defensive only.
    if (txn) headers.set(entry.txnId, { kind: txn.kind, memo: txn.memo })
  }

  return entries.flatMap((entry) => {
    const header = headers.get(entry.txnId)
    return header ? [historyEntry(entry, header)] : []
  })
}

/** Activities that changed spendable credits, with the balance after each one. */
const readWalletMovements = async (ctx: QueryCtx, walletId: Id<'wallets'>, limit: number) => {
  const movements: Omit<WalletMovement, 'kind' | 'memo'>[] = []
  let movement: Omit<WalletMovement, 'kind' | 'memo' | 'amount'> | undefined
  let amount = 0n
  for await (const entry of ctx.db
    .query('ledgerEntries')
    .withIndex('by_walletId_and_bucket_and_createdAt', (q) => q.eq('walletId', walletId).eq('bucket', 'available'))
    .order('desc')) {
    if (movement?._id !== entry.txnId) {
      if (movement && amount !== 0n) movements.push({ ...movement, amount: Number(amount) })
      if (movements.length === limit) break
      // Newest first, so this leg carries the balance at the end of the activity.
      movement = { _id: entry.txnId, createdAt: entry.createdAt, balanceAfter: entry.balanceAfter }
      amount = 0n
    }
    amount += BigInt(entry.amount)
  }
  if (movement && amount !== 0n && movements.length < limit) {
    movements.push({ ...movement, amount: Number(amount) })
  }

  const joined = await Promise.all(movements.map(async (row) => {
    const txn = await ctx.db.get('ledgerTransactions', row._id)
    return txn ? { ...row, kind: txn.kind, memo: txn.memo } : null
  }))
  return joined.filter((row) => row !== null)
}

/** The signed-in user's own wallet, or `null` when signed out, unseen, or never allocated credits. */
const findMyWallet = async (ctx: QueryCtx) => {
  const identity = await ctx.auth.getUserIdentity()
  if (!identity) return null

  const user = await getUserByTokenIdentifier(ctx, identity.tokenIdentifier)
  if (!user) return null

  // A user holds one wallet per account they play on; the oldest is the one a
  // profile shows. Deliberately `.first()` and not the `.unique()` that
  // `balanceForCurrentUser` uses on its own index: a second row must read as a
  // profile, not as a `ConvexError` in the hero tile. Pinned by
  // "myWallet returns the oldest wallet" in `my-reads.test.ts`.
  return await ctx.db
    .query('wallets')
    .withIndex('by_userId', (q) => q.eq('userId', user._id))
    .first()
}

/** What the signed-in user can spend on one account: 0 until they have a wallet there. */
export const balanceForCurrentUser = query({
  args: { accountSlug: v.string() },
  returns: v.number(),
  handler: async (ctx, { accountSlug }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) return 0

    const account = await getAccountBySlug(ctx, accountSlug.trim().toLowerCase())
    const user = account && (await getUserByTokenIdentifier(ctx, identity.tokenIdentifier))
    if (!account || !user) return 0

    const wallet = await ctx.db
      .query('wallets')
      .withIndex('by_accountId_and_userId', (q) => q.eq('accountId', account._id).eq('userId', user._id))
      .unique()
    return wallet?.available ?? 0
  }
})

/** A partner's wallets and whether any winner is waiting for float. */
export const partnerWallets = query({
  args: { accountId: v.id('accounts') },
  returns: v.object({
    float: v.union(schema.doc('wallets'), v.null()),
    earnings: v.union(schema.doc('wallets'), v.null()),
    hasPendingPayouts: v.boolean()
  }),
  handler: async (ctx, { accountId }) => {
    await requireAccountReader(ctx, accountId)
    const wallets = await findPartnerWallets(ctx, accountId)
    const pending = await ctx.db
      .query('tickets')
      .withIndex('by_accountId_and_awaitingFloat', (q) => q.eq('accountId', accountId).eq('awaitingFloat', true))
      .first()
    return { ...wallets, hasPendingPayouts: pending !== null }
  }
})

/**
 * A partner float's recent movements, newest first, each carrying the kind and
 * memo of the transaction it belongs to.
 *
 * An entry on its own says only how much moved: what the money *was* lives on
 * the transaction. The console shows a float's history as lines an operator can
 * read ("Opening grant", "MPESA-1"), so the join happens here rather than
 * leaving every caller to make it. Capped rather than paginated: this is the
 * recent life of an account, not an audit trail.
 */
export const partnerFloatHistory = query({
  args: { accountId: v.id('accounts'), limit: v.optional(v.number()) },
  returns: v.array(historyEntryValidator),
  handler: async (ctx, { accountId, limit }) => {
    await requireAccountReader(ctx, accountId)

    const { float } = await findPartnerWallets(ctx, accountId)
    if (!float) return []

    const take = Math.min(Math.max(Math.floor(limit ?? FLOAT_HISTORY_LIMIT), 1), FLOAT_HISTORY_LIMIT)
    const entries = await ctx.db
      .query('ledgerEntries')
      .withIndex('by_walletId_and_createdAt', (q) => q.eq('walletId', float._id))
      .order('desc')
      .take(take)

    return await withTransactionHeaders(ctx, entries)
  }
})

/** Linked houses read for one contact. */
const MY_HOUSE_LIMIT = 50
const OVERVIEW_WALLET_READ_LIMIT = 2_000
const OVERVIEW_PLAYER_READ_LIMIT = 2_000
const OVERVIEW_TICKET_READ_LIMIT = 5_000

const overviewSales = v.object({ sales: v.number(), tickets: v.number(), partial: v.boolean() })

/** House, wallet, player and ticket figures for the caller's usable houses. */
export const myHouseOverview = query({
  args: { dayStart: v.number() },
  returns: v.object({
    houseCount: v.number(),
    housesPartial: v.boolean(),
    circulatingCredits: v.number(),
    creditsPartial: v.boolean(),
    playerCount: v.number(),
    playersPartial: v.boolean(),
    sales: v.object({ today: overviewSales, week: overviewSales, month: overviewSales })
  }),
  handler: async (ctx, { dayStart }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    const dayEnd = dayStart + DAY_MS
    const manila = new Date(dayStart + MANILA_OFFSET_MS)
    if (!Number.isFinite(manila.getTime()) || dayStart !== startOfManilaDay(dayStart)) {
      throw new ConvexError('Expected the start of a Manila calendar day.')
    }
    const daysSinceMonday = (manila.getUTCDay() + 6) % 7
    const weekStart = dayStart - daysSinceMonday * DAY_MS
    const monthStart = dayStart - (manila.getUTCDate() - 1) * DAY_MS

    const accounts = await ctx.db
      .query('accounts')
      .withIndex('by_primaryContact_tokenIdentifier', (q) =>
        q.eq('primaryContact.tokenIdentifier', identity.tokenIdentifier)
      )
      .take(MY_HOUSE_LIMIT + 1)
    const houses = accounts.slice(0, MY_HOUSE_LIMIT).filter((account) => canUseAccount(account.status))
    const housesPartial = accounts.length > MY_HOUSE_LIMIT
    let creditsPartial = housesPartial
    let circulatingCredits = 0
    let walletsRemaining = OVERVIEW_WALLET_READ_LIMIT
    let playerCount = 0
    let playersPartial = housesPartial
    let ticketsRemaining = OVERVIEW_TICKET_READ_LIMIT
    const emptySales = () => ({ sales: 0, tickets: 0, partial: housesPartial })
    const sales = { today: emptySales(), week: emptySales(), month: emptySales() }
    const periods = [[dayStart, sales.today], [weekStart, sales.week], [monthStart, sales.month]] as const

    for (const house of houses) {
      // A wallet can still hold credits after its player switches houses.
      const wallets = await ctx.db
        .query('wallets')
        .withIndex('by_accountId_and_kind', (q) => q.eq('accountId', house._id).eq('kind', 'user'))
        .take(walletsRemaining + 1)
      for (const wallet of wallets.slice(0, walletsRemaining)) circulatingCredits += wallet.available + wallet.held
      if (wallets.length > walletsRemaining) creditsPartial = true
      walletsRemaining -= Math.min(walletsRemaining, wallets.length)

      const playersRemaining = OVERVIEW_PLAYER_READ_LIMIT - playerCount
      const players = await ctx.db
        .query('users')
        .withIndex('by_selectedAccountId', (q) => q.eq('selectedAccountId', house._id))
        .take(playersRemaining + 1)
      if (players.length > playersRemaining) playersPartial = true
      playerCount += Math.min(playersRemaining, players.length)

      const tickets = await ctx.db
        .query('tickets')
        .withIndex('by_accountId_and_createdAt', (q) =>
          q.eq('accountId', house._id).gte('createdAt', Math.min(weekStart, monthStart)).lt('createdAt', dayEnd)
        )
        .order('desc')
        .take(ticketsRemaining + 1)
      const firstOmitted = tickets[ticketsRemaining]
      for (const [start, total] of periods) {
        if (firstOmitted && firstOmitted.createdAt >= start) total.partial = true
      }
      for (const ticket of tickets.slice(0, ticketsRemaining)) {
        for (const [start, total] of periods) {
          if (ticket.createdAt < start) continue
          total.sales += ticket.cost
          total.tickets += 1
        }
      }
      ticketsRemaining -= Math.min(ticketsRemaining, tickets.length)
    }

    return { houseCount: houses.length, housesPartial, circulatingCredits, creditsPartial, playerCount, playersPartial, sales }
  }
})

const balanceValidator = v.union(v.object({ available: v.number(), held: v.number() }), v.null())
const readBalance = (wallet: { available: number; held: number } | null) =>
  wallet ? { available: wallet.available, held: wallet.held } : null

/**
 * The wallets of every house the caller is the linked contact of, with each
 * float's recent movements. A top-up is claimed into the house's float, not
 * into the contact's own wallet, so this is where a claim shows up on `/me`.
 * Matches on the identity's token like `myHouses`, and returns balances only:
 * floors, ids of other wallets and payout details stay out.
 */
export const myHouseWallets = query({
  args: {},
  returns: v.array(
    v.object({
      accountId: v.id('accounts'),
      name: v.string(),
      float: balanceValidator,
      earnings: balanceValidator,
      entries: v.array(walletMovementValidator)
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
      .take(MY_HOUSE_LIMIT)

    const houses = []
    for (const account of accounts) {
      const { float, earnings } = await findPartnerWallets(ctx, account._id)
      houses.push({
        accountId: account._id,
        name: account.name,
        float: readBalance(float),
        earnings: readBalance(earnings),
        entries: float ? await readWalletMovements(ctx, float._id, MY_HISTORY_LIMIT) : []
      })
    }

    return houses.sort((a, b) => a.name.localeCompare(b.name))
  }
})

/**
 * One player as their banker sees them: who they are, what they hold at the
 * house, how that has moved, and what the house has left to give. Only the
 * house's linked contact may read it, and only for someone who plays there;
 * both refusals read the same, so an id tells a stranger nothing. Like
 * `myPlayers`, it carries a display name and picture and nothing private.
 */
export const playerAtMyHouse = query({
  args: { accountId: v.id('accounts'), userId: v.id('users') },
  returns: v.union(
    v.null(),
    v.object({
      houseName: v.string(),
      /** What the house can still hand out. */
      floatAvailable: v.number(),
      name: v.string(),
      imageUrl: v.union(v.string(), v.null()),
      joinedAt: v.number(),
      balance: v.number(),
      held: v.number(),
      isFrozen: v.boolean(),
      entries: v.array(historyEntryValidator)
    })
  ),
  handler: async (ctx, { accountId, userId }) => {
    const { account } = await requireAccountManager(ctx, accountId)

    const player = await ctx.db.get('users', userId)
    const wallet = player ? await findUserWallet(ctx, accountId, userId) : null
    if (!player || (player.selectedAccountId !== accountId && !wallet)) return null

    const { float } = await findPartnerWallets(ctx, accountId)
    const entries = wallet
      ? await ctx.db
          .query('ledgerEntries')
          .withIndex('by_walletId_and_createdAt', (q) => q.eq('walletId', wallet._id))
          .order('desc')
          .take(MY_HISTORY_LIMIT)
      : []

    return {
      houseName: account.name,
      floatAvailable: float?.status === 'active' ? allocatableFloat(float) : 0,
      name: player.nickname ?? player.name ?? player.preferredUsername ?? 'Player',
      imageUrl: player.imageUrl ?? null,
      joinedAt: player.createdAt,
      balance: wallet?.available ?? 0,
      held: wallet?.held ?? 0,
      isFrozen: wallet?.status === 'frozen',
      entries: await withTransactionHeaders(ctx, entries)
    }
  }
})

/** The caller's own wallet. Takes no id: it is derived from the identity, so there is nothing to probe. */
export const myWallet = query({
  args: {},
  returns: v.union(schema.doc('wallets'), v.null()),
  handler: async (ctx) => await findMyWallet(ctx)
})

/**
 * The caller's own recent wallet activities, newest first.
 */
export const myLedgerHistory = query({
  args: { limit: v.optional(v.number()) },
  returns: v.array(walletMovementValidator),
  handler: async (ctx, { limit }) => {
    const wallet = await findMyWallet(ctx)
    if (!wallet) return []

    // Clamps up to 1, like `partnerFloatHistory` beside it; `plays.q.mine`
    // reads a non-positive limit as malformed and falls back to its own page
    // size. Each follows its own neighbourhood's convention.
    const requested = limit === undefined || Number.isNaN(limit) ? MY_HISTORY_LIMIT : Math.floor(limit)
    const take = Math.min(Math.max(requested, 1), MY_HISTORY_LIMIT)
    return await readWalletMovements(ctx, wallet._id, take)
  }
})

/**
 * A wallet's history, newest first. Readable by staff, by the manager of the
 * wallet's account, and by the person a user wallet belongs to. System wallets
 * have no account and no owner, so only staff reach them. Every refusal reads
 * the same, so a caller cannot probe which wallet ids exist.
 */
export const walletEntries = query({
  args: { walletId: v.id('wallets'), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(schema.doc('ledgerEntries')),
  handler: async (ctx, { walletId, paginationOpts }) => {
    const identity = await ctx.auth.getUserIdentity()
    if (!identity) throw new ConvexError('Unauthorized.')

    if (!isPlatformStaff(identity)) {
      const wallet = await ctx.db.get('wallets', walletId)
      if (!wallet) throw new ConvexError('Unauthorized.')

      const owner = wallet.kind === 'user' && wallet.userId ? await ctx.db.get('users', wallet.userId) : null
      if (owner?.tokenIdentifier !== identity.tokenIdentifier) {
        if (!wallet.accountId) throw new ConvexError('Unauthorized.')
        await requireAccountManager(ctx, wallet.accountId)
      }
    }

    return await ctx.db
      .query('ledgerEntries')
      .withIndex('by_walletId_and_createdAt', (q) => q.eq('walletId', walletId))
      .order('desc')
      .paginate(paginationOpts)
  }
})

const requireLedgerPageSize = (numItems: number) => {
  if (!Number.isInteger(numItems) || numItems < 1 || numItems > FLOAT_HISTORY_LIMIT) {
    throw new ConvexError('Invalid ledger page size.')
  }
}

/** The entries for one of the caller’s house wallets, newest first. */
export const houseWalletEntries = query({
  args: {
    accountId: v.id('accounts'),
    wallet: v.union(v.literal('float'), v.literal('earnings')),
    paginationOpts: paginationOptsValidator
  },
  returns: paginationResultValidator(historyEntryValidator),
  handler: async (ctx, { accountId, wallet, paginationOpts }) => {
    await requireAccountManager(ctx, accountId)
    requireLedgerPageSize(paginationOpts.numItems)

    const selected = (await findPartnerWallets(ctx, accountId))[wallet]
    if (!selected) return { page: [], isDone: true, continueCursor: '' }
    const entries = await ctx.db
      .query('ledgerEntries')
      .withIndex('by_walletId_and_createdAt', (q) => q.eq('walletId', selected._id))
      .order('desc')
      .paginate(paginationOpts)

    return { ...entries, page: await withTransactionHeaders(ctx, entries.page) }
  }
})

/** Posted winner debits, including historical payouts from Earnings. */
export const houseWinnerPayouts = query({
  args: { accountId: v.id('accounts'), paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(historyEntryValidator.extend({
    ...playerDisplayFields,
    payoutSource: v.union(v.literal('float'), v.literal('earnings'))
  })),
  handler: async (ctx, { accountId, paginationOpts }) => {
    await requireAccountManager(ctx, accountId)
    requireLedgerPageSize(paginationOpts.numItems)

    const { float, earnings } = await findPartnerWallets(ctx, accountId)
    if (!float && !earnings) return { page: [], isDone: true, continueCursor: '' }
    const winners = await ctx.db
      .query('tickets')
      .withIndex('by_accountId_and_status_and_settledAt', (q) => q.eq('accountId', accountId).eq('status', 'won'))
      .order('desc')
      .paginate(paginationOpts)

    const readPlayer = createPlayerDisplayReader(ctx)
    const payouts = await Promise.all(winners.page.map(async (ticket) => {
      const txn = await ctx.db
        .query('ledgerTransactions')
        .withIndex('by_idempotencyKey', (q) => q.eq('idempotencyKey', `ticket-settle:${ticket._id}`))
        .unique()
      if (!txn || txn.kind !== 'ticketCapture' || txn.accountId !== accountId) return null

      const entries = await ctx.db
        .query('ledgerEntries')
        .withIndex('by_txnId', (q) => q.eq('txnId', txn._id))
        .take(MAX_LEDGER_LEGS)
      const debit = entries.find((entry) => entry.bucket === 'available' && entry.amount < 0 &&
        (entry.walletId === float?._id || entry.walletId === earnings?._id))
      if (!debit) return null
      const payoutSource = debit.walletId === float?._id ? 'float' as const : 'earnings' as const
      return { ...historyEntry(debit, txn), ...await readPlayer(ticket.userId), payoutSource }
    }))

    return { ...winners, page: payouts.filter((payout) => payout !== null) }
  }
})
