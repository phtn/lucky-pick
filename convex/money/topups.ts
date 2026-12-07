import { ConvexError, v } from 'convex/values'
import { canUseAccount } from '../../src/lib/accounts/accounts'
import { CREDIT_CURRENCY, isTopupAmount } from '../../src/lib/money/credits'
import { internal } from '../_generated/api'
import type { Doc, Id } from '../_generated/dataModel'
import { mutation, query, type MutationCtx, type QueryCtx } from '../_generated/server'
import { requireAccountManager, requireGodIdentity, requireStaffIdentity } from '../accounts/helpers'
import { isTopGod } from '../lib/auth'
import { post } from '../ledger/post'
import { notify } from '../notifications/helpers'
import { getPartnerWallets, getSystemWallet } from '../ledger/wallets'
import schema from '../schema'
import { trimOrNull } from '../utils'
import { TOPUP_POLICY_CHANGE_LIMIT, topupStatusSchema } from './d'

/**
 * Top-ups are the only way credits come into existence, so they are
 * maker-checker: one god records that money arrived (`request`) and a different
 * god confirms it (`approve`). Approval tells the house's contact, who then
 * takes the credits (`claim`), and only that claim mints. Nothing here moves a
 * balance except through `post()`.
 *
 * "A different god" is the default, not a constant: a top god can switch that
 * one check off (`setSecondGodRule`), after which the maker may decide their
 * own request. Every flip is logged, and a decided request still records its
 * maker and its checker, so a self-approval reads as one.
 */

const DEFAULT_LIST_LIMIT = 100
// Bounds on `claimable`: a contact fronts a handful of houses, each with few requests waiting.
const CLAIMABLE_ACCOUNT_LIMIT = 50
const CLAIMABLE_PER_ACCOUNT_LIMIT = 50
const MAX_LIST_LIMIT = 250
const PAYMENT_REFERENCE_MAX_LENGTH = 120
const NOTE_MAX_LENGTH = 2_000

const normalizeListLimit = (limit: number | undefined) => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_LIST_LIMIT
  }

  return Math.min(Math.max(Math.floor(limit), 1), MAX_LIST_LIMIT)
}

const assertTopupAmount = (amount: number) => {
  if (!isTopupAmount(amount)) {
    throw new ConvexError('A top-up must be a whole number of credits from 1 to 10,000,000.')
  }
}

/** `null` stays `null` (the opening grant has no payment); a given reference must say something. */
const normalizePaymentReference = (reference: string | null) => {
  if (reference === null) {
    return null
  }

  const trimmed = reference.trim()

  if (trimmed.length < 1 || trimmed.length > PAYMENT_REFERENCE_MAX_LENGTH) {
    throw new ConvexError(`A payment reference of 1 to ${PAYMENT_REFERENCE_MAX_LENGTH} characters is required.`)
  }

  return trimmed
}

const normalizeNote = (note: string | null | undefined) => {
  const trimmed = trimOrNull(note)

  if (trimmed && trimmed.length > NOTE_MAX_LENGTH) {
    throw new ConvexError('Notes must be 2,000 characters or fewer.')
  }

  return trimmed
}

/**
 * Records a pending request. A plain helper, not a registered function, so the
 * account-creation mutation can reuse it for the opening grant in the same
 * transaction. Callers are responsible for having authorized the maker.
 */
export async function createTopupRequest(
  ctx: MutationCtx,
  args: {
    accountId: Id<'accounts'>
    amount: number
    paymentReference: string | null
    note: string | null
    makerTokenIdentifier: string
  }
): Promise<Id<'topupRequests'>> {
  // Validated before any read so a malformed request fails fast and writes nothing.
  assertTopupAmount(args.amount)
  const paymentReference = normalizePaymentReference(args.paymentReference)
  const note = normalizeNote(args.note)

  const account = await ctx.db.get('accounts', args.accountId)

  if (!account) {
    throw new ConvexError('Account not found.')
  }

  if (account.status === 'closed') {
    throw new ConvexError('This account is closed.')
  }

  const now = Date.now()

  return await ctx.db.insert('topupRequests', {
    accountId: args.accountId,
    amount: args.amount,
    currency: CREDIT_CURRENCY,
    paymentReference,
    note,
    status: 'pending',
    makerTokenIdentifier: args.makerTokenIdentifier,
    checkerTokenIdentifier: null,
    decisionNote: null,
    decidedAt: null,
    txnId: null,
    createdAt: now,
    updatedAt: now
  })
}

/** No row means the rule has never been switched, and it starts on. */
const requiresSecondGod = async (ctx: QueryCtx | MutationCtx) =>
  (await ctx.db.query('topupPolicy').first())?.requireSecondGod ?? true

/** Every decision is made on a request that is still waiting; anything else has already been settled. */
const getPendingRequest = async (ctx: MutationCtx, id: Id<'topupRequests'>) => {
  const request = await ctx.db.get('topupRequests', id)

  if (!request) {
    throw new ConvexError('Top-up request not found.')
  }

  if (request.status !== 'pending') {
    throw new ConvexError(`This top-up is already ${request.status}.`)
  }

  return request
}

export const request = mutation({
  args: {
    accountId: v.id('accounts'),
    amount: v.number(),
    paymentReference: v.string(),
    note: v.optional(v.string())
  },
  returns: v.id('topupRequests'),
  handler: async (ctx, { accountId, amount, paymentReference, note }) => {
    const identity = await requireGodIdentity(ctx)

    // Unlike the opening grant, a hand-entered top-up must say which payment it answers to.
    return await createTopupRequest(ctx, {
      accountId,
      amount,
      paymentReference,
      note: note ?? null,
      makerTokenIdentifier: identity.tokenIdentifier
    })
  }
})

export const approve = mutation({
  args: { id: v.id('topupRequests'), decisionNote: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { id, decisionNote }) => {
    const identity = await requireGodIdentity(ctx)
    const note = normalizeNote(decisionNote)
    const topup = await getPendingRequest(ctx, id)

    // The point of maker-checker: the god who recorded the payment cannot also be the one who confirms it.
    if (topup.makerTokenIdentifier === identity.tokenIdentifier && (await requiresSecondGod(ctx))) {
      throw new ConvexError('A top-up must be approved by someone other than the god who requested it.')
    }

    // Re-checked here because the account may have closed since the request was made.
    const account = await ctx.db.get('accounts', topup.accountId)

    if (!account) {
      throw new ConvexError('Account not found.')
    }

    if (account.status === 'closed') {
      throw new ConvexError('This account is closed.')
    }

    // Approval mints nothing. It marks the request as the house's to claim and
    // tells its contact; the credits move when they claim it.
    const now = Date.now()
    await ctx.db.patch('topupRequests', id, {
      status: 'approved',
      checkerTokenIdentifier: identity.tokenIdentifier,
      decisionNote: note,
      decidedAt: now,
      updatedAt: now
    })

    await notify(ctx, {
      userId: account.primaryContact.userId,
      kind: 'topup-approved',
      accountId: account._id,
      accountName: account.name,
      amount: topup.amount
    })

    return null
  }
})

/**
 * The house's contact takes an approved top-up into the float. Only the linked
 * primary contact of a usable account may: `requireAccountManager` refuses a
 * god, a stranger and a suspended or closed house alike.
 */
export const claim = mutation({
  args: { id: v.id('topupRequests') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const topup = await ctx.db.get('topupRequests', id)
    // One refusal for a missing request and for someone else's, so an id tells a stranger nothing.
    if (!topup) throw new ConvexError('Unauthorized.')

    const { identity } = await requireAccountManager(ctx, topup.accountId)

    // A `txnId` means it has minted already: claimed, or approved before claiming existed.
    if (topup.status === 'claimed' || topup.txnId !== null) {
      throw new ConvexError('This top-up has already been claimed.')
    }
    if (topup.status !== 'approved') {
      throw new ConvexError(`This top-up is ${topup.status} and cannot be claimed.`)
    }

    const issuance = await getSystemWallet(ctx, 'issuance')
    const { float } = await getPartnerWallets(ctx, topup.accountId)

    // The key is derived from the request, so even a replay that got past the status check cannot mint twice.
    const { txnId } = await post(ctx, {
      kind: 'mint',
      idempotencyKey: `topup:${id}`,
      actorTokenIdentifier: identity.tokenIdentifier,
      accountId: topup.accountId,
      ref: { type: 'topup', id },
      memo: topup.paymentReference,
      legs: [
        { walletId: issuance._id, bucket: 'available', amount: -topup.amount },
        { walletId: float._id, bucket: 'available', amount: topup.amount }
      ]
    })

    const now = Date.now()
    await ctx.db.patch('topupRequests', id, {
      status: 'claimed',
      txnId,
      claimedAt: now,
      claimedBy: identity.tokenIdentifier,
      updatedAt: now
    })
    await ctx.scheduler.runAfter(0, internal.tickets.settle.retryFloatSettlements, { accountId: topup.accountId })

    return null
  }
})

/**
 * The approved top-ups the caller can claim, across every house they are the
 * linked contact of, oldest first. Narrow on purpose: the payment reference and
 * the gods' identifiers are the console's business, not the house's.
 */
export const claimable = query({
  args: {},
  returns: v.array(
    v.object({
      id: v.id('topupRequests'),
      accountId: v.id('accounts'),
      accountName: v.string(),
      amount: v.number(),
      approvedAt: v.number()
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
      .take(CLAIMABLE_ACCOUNT_LIMIT)

    const rows = []
    for (const account of accounts) {
      // A suspended or closed house could not claim, so it is not offered one.
      if (!canUseAccount(account.status)) continue

      const requests = await ctx.db
        .query('topupRequests')
        .withIndex('by_accountId_and_status', (q) => q.eq('accountId', account._id).eq('status', 'approved'))
        .take(CLAIMABLE_PER_ACCOUNT_LIMIT)

      for (const request of requests) {
        // Approved before claiming existed: already minted, nothing left to take.
        if (request.txnId !== null) continue
        rows.push({
          id: request._id,
          accountId: account._id,
          accountName: account.name,
          amount: request.amount,
          approvedAt: request.decidedAt ?? request.updatedAt
        })
      }
    }

    return rows.sort((a, b) => a.approvedAt - b.approvedAt)
  }
})

export const reject = mutation({
  args: { id: v.id('topupRequests'), decisionNote: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, decisionNote }) => {
    const identity = await requireGodIdentity(ctx)
    const note = normalizeNote(decisionNote)

    if (!note) {
      throw new ConvexError('A rejection needs a reason.')
    }

    const topup = await getPendingRequest(ctx, id)

    // A maker who has changed their mind withdraws the request instead; only a checker refuses it.
    if (topup.makerTokenIdentifier === identity.tokenIdentifier && (await requiresSecondGod(ctx))) {
      throw new ConvexError('A top-up must be rejected by someone other than the god who requested it.')
    }

    const now = Date.now()
    await ctx.db.patch('topupRequests', id, {
      status: 'rejected',
      checkerTokenIdentifier: identity.tokenIdentifier,
      decisionNote: note,
      decidedAt: now,
      updatedAt: now
    })

    const account = await ctx.db.get('accounts', topup.accountId)
    if (account) {
      await notify(ctx, {
        userId: account.primaryContact.userId,
        kind: 'topup-rejected',
        accountId: account._id,
        accountName: account.name,
        amount: topup.amount
      })
    }

    return null
  }
})

export const cancel = mutation({
  args: { id: v.id('topupRequests') },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const identity = await requireGodIdentity(ctx)
    const topup = await getPendingRequest(ctx, id)

    if (topup.makerTokenIdentifier !== identity.tokenIdentifier) {
      throw new ConvexError('Only the god who requested a top-up can cancel it.')
    }

    const now = Date.now()
    await ctx.db.patch('topupRequests', id, { status: 'cancelled', decidedAt: now, updatedAt: now })

    return null
  }
})

/** The rule as it stands, and who last switched it. `null` fields mean it never has been. */
export const policy = query({
  args: {},
  returns: v.object({
    requireSecondGod: v.boolean(),
    updatedAt: v.union(v.number(), v.null()),
    updatedBy: v.union(v.string(), v.null())
  }),
  handler: async (ctx) => {
    await requireStaffIdentity(ctx)

    const row = await ctx.db.query('topupPolicy').first()
    return {
      requireSecondGod: row?.requireSecondGod ?? true,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null
    }
  }
})

/** The most recent flips of the rule, newest first. */
export const policyChanges = query({
  args: {},
  returns: v.array(schema.doc('topupPolicyChanges')),
  handler: async (ctx) => {
    await requireStaffIdentity(ctx)
    return await ctx.db.query('topupPolicyChanges').order('desc').take(TOPUP_POLICY_CHANGE_LIMIT)
  }
})

/**
 * Switches the second-god check on or off. Reserved for a top god: with the
 * rule off one god can mint alone, so the gods it constrains cannot be the ones
 * to lift it. Setting it to what it already is changes and logs nothing.
 */
export const setSecondGodRule = mutation({
  args: { requireSecondGod: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { requireSecondGod }) => {
    const identity = await ctx.auth.getUserIdentity()

    if (!identity || !isTopGod(identity)) {
      throw new ConvexError('Changing the approval rule requires a top-god account.')
    }

    const row = await ctx.db.query('topupPolicy').first()
    if ((row?.requireSecondGod ?? true) === requireSecondGod) return null

    const now = Date.now()
    const next = { requireSecondGod, updatedAt: now, updatedBy: identity.tokenIdentifier }

    if (row) {
      await ctx.db.patch('topupPolicy', row._id, next)
    } else {
      await ctx.db.insert('topupPolicy', next)
    }

    await ctx.db.insert('topupPolicyChanges', {
      requireSecondGod,
      actorTokenIdentifier: identity.tokenIdentifier,
      actorLabel: identity.email ?? identity.name ?? identity.subject,
      createdAt: now
    })

    return null
  }
})

/**
 * Who is asking. A pending request offers its maker a cancel and everyone else
 * an approve or a reject, and the console can only tell which by comparing the
 * request's maker with the caller's own identifier.
 */
export const viewer = query({
  args: {},
  returns: v.string(),
  handler: async (ctx) => (await requireStaffIdentity(ctx)).tokenIdentifier
})

/** The console's top-up queue: newest first, capped, optionally narrowed by status and/or account. */
export const list = query({
  args: {
    status: v.optional(topupStatusSchema),
    accountId: v.optional(v.id('accounts')),
    limit: v.optional(v.number())
  },
  returns: v.array(schema.doc('topupRequests')),
  handler: async (ctx, { status, accountId, limit }): Promise<Doc<'topupRequests'>[]> => {
    await requireStaffIdentity(ctx)

    const take = normalizeListLimit(limit)

    if (accountId) {
      const byAccount = ctx.db
        .query('topupRequests')
        .withIndex('by_accountId_and_createdAt', (q) => q.eq('accountId', accountId))
        .order('desc')

      // One account has few requests, so filtering its history by status stays small.
      return await (status ? byAccount.filter((q) => q.eq(q.field('status'), status)) : byAccount).take(take)
    }

    if (status) {
      return await ctx.db
        .query('topupRequests')
        .withIndex('by_status_and_createdAt', (q) => q.eq('status', status))
        .order('desc')
        .take(take)
    }

    return await ctx.db.query('topupRequests').order('desc').take(take)
  }
})
