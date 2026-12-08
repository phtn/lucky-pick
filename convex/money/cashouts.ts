import { paginationOptsValidator, paginationResultValidator } from 'convex/server'
import { ConvexError, v } from 'convex/values'
import { canUseAccount } from '../../src/lib/accounts/accounts'
import { internal } from '../_generated/api'
import type { Doc } from '../_generated/dataModel'
import { mutation, query, type MutationCtx } from '../_generated/server'
import { requireAccountManager } from '../accounts/helpers'
import { post, type Leg } from '../ledger/post'
import { findUserWallet, getPartnerWallets } from '../ledger/wallets'
import { notify } from '../notifications/helpers'
import { createPlayerDisplayReader, getUserByTokenIdentifier, playerDisplayFields } from '../users/q'
import { cashoutStatus } from './cashoutData'

const cashoutRow = v.object({
  id: v.id('cashoutRequests'),
  amount: v.number(),
  status: cashoutStatus,
  createdAt: v.number()
})

const readCashout = (row: Doc<'cashoutRequests'>) => ({
  id: row._id, amount: row.amount, status: row.status, createdAt: row._creationTime
})

export const request = mutation({
  args: { accountId: v.id('accounts'), amount: v.number(), requestId: v.string() },
  returns: v.id('cashoutRequests'),
  handler: async (ctx, { accountId, amount, requestId }) => {
    const identity = await ctx.auth.getUserIdentity()
    const user = identity && await getUserByTokenIdentifier(ctx, identity.tokenIdentifier)
    if (!identity || !user) throw new ConvexError('Sign in to request a cashout.')
    if (!Number.isSafeInteger(amount) || amount < 1) throw new ConvexError('Enter a positive whole number of credits.')
    if (!/^[A-Za-z0-9-]{8,64}$/.test(requestId)) throw new ConvexError('This request is malformed. Reload and try again.')

    const existing = await ctx.db.query('cashoutRequests')
      .withIndex('by_userId_and_requestId', (q) => q.eq('userId', user._id).eq('requestId', requestId))
      .unique()
    if (existing) {
      if (existing.amount !== amount || existing.accountId !== accountId) {
        throw new ConvexError('This request was already recorded with different details.')
      }
      return existing._id
    }

    const [account, wallet] = await Promise.all([ctx.db.get('accounts', accountId), findUserWallet(ctx, accountId, user._id)])
    if (!account || !wallet) throw new ConvexError('You don’t have a wallet with this banker.')
    if (!canUseAccount(account.status) || !account.primaryContact.userId) {
      throw new ConvexError('This banker is unavailable for cashout requests.')
    }
    if (wallet.status !== 'active') throw new ConvexError('This wallet is frozen.')
    if (amount > wallet.available) throw new ConvexError('Enter an amount within your available balance.')

    const id = await ctx.db.insert('cashoutRequests', { userId: user._id, accountId, walletId: wallet._id, requestId, amount, status: 'pending' })
    await post(ctx, {
      kind: 'cashoutHold', idempotencyKey: `cashout-hold:${id}`, actorTokenIdentifier: identity.tokenIdentifier,
      accountId, ref: { type: 'cashout', id }, memo: null,
      legs: [{ walletId: wallet._id, bucket: 'available', amount: -amount }, { walletId: wallet._id, bucket: 'held', amount }]
    })
    await notify(ctx, { userId: account.primaryContact.userId, kind: 'cashout-requested', accountId, accountName: account.name, amount })
    return id
  }
})

async function creditFloat(ctx: MutationCtx, row: Doc<'cashoutRequests'>, actorTokenIdentifier: string) {
  const { accountId, walletId, amount, _id } = row
  const { float } = await getPartnerWallets(ctx, accountId)
  const { txnId, replayed } = await post(ctx, {
    kind: 'cashoutApprove', idempotencyKey: `cashout-approved:${_id}`, actorTokenIdentifier,
    accountId, ref: { type: 'cashout', id: _id }, memo: null,
    legs: [{ walletId, bucket: 'held', amount: -amount }, { walletId: float._id, bucket: 'available', amount }]
  })
  if (!replayed) await ctx.scheduler.runAfter(0, internal.tickets.settle.retryFloatSettlements, { accountId })
  return txnId
}

export const review = mutation({
  args: { id: v.id('cashoutRequests'), decision: v.union(v.literal('approved'), v.literal('rejected'), v.literal('paid')) },
  returns: v.null(),
  handler: async (ctx, { id, decision }) => {
    const row = await ctx.db.get('cashoutRequests', id)
    if (!row) throw new ConvexError('Unauthorized.')
    const { identity } = await requireAccountManager(ctx, row.accountId)
    if (row.status === decision) return null
    if (row.status === 'paid' || row.status === 'rejected' || (decision === 'paid' && row.status !== 'approved')) {
      throw new ConvexError(`This cashout is ${row.status}.`)
    }

    const now = Date.now()
    const closed = { closedAt: now, closedBy: identity.tokenIdentifier }
    if (decision === 'approved') {
      const floatCreditTxnId = await creditFloat(ctx, row, identity.tokenIdentifier)
      await ctx.db.patch('cashoutRequests', id, {
        status: decision, approvedAt: now, approvedBy: identity.tokenIdentifier, floatCreditTxnId
      })
      return null
    }

    if (decision === 'paid') {
      // Requests approved under the old flow still have their credits on hold.
      const floatCreditTxnId = row.floatCreditTxnId ?? await creditFloat(ctx, row, row.approvedBy ?? identity.tokenIdentifier)
      await ctx.db.patch('cashoutRequests', id, { status: decision, floatCreditTxnId, ...closed })
      return null
    }

    let debit: Leg = { walletId: row.walletId, bucket: 'held', amount: -row.amount }
    if (row.floatCreditTxnId) {
      const { float } = await getPartnerWallets(ctx, row.accountId)
      if (float.available - row.amount < (float.floor ?? 0)) {
        throw new ConvexError('The float has insufficient credits to refund this cashout.')
      }
      debit = { walletId: float._id, bucket: 'available', amount: -row.amount }
    }
    await post(ctx, {
      kind: 'cashoutRelease',
      idempotencyKey: `cashout-${decision}:${id}`, actorTokenIdentifier: identity.tokenIdentifier,
      accountId: row.accountId, ref: { type: 'cashout', id }, memo: null,
      legs: [debit, { walletId: row.walletId, bucket: 'available', amount: row.amount }]
    })
    await ctx.db.patch('cashoutRequests', id, { status: decision, ...closed })
    return null
  }
})

const cashoutWallet = v.object({ accountId: v.id('accounts'), accountName: v.string(), available: v.number(), canRequest: v.boolean() })

export const mine = query({
  args: {},
  returns: v.object({ wallets: v.array(cashoutWallet), requests: v.array(cashoutRow.extend({ accountName: v.string() })) }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity()
    const user = identity && await getUserByTokenIdentifier(ctx, identity.tokenIdentifier)
    if (!user) return { wallets: [], requests: [] }

    const [wallets, requests] = await Promise.all([
      ctx.db.query('wallets').withIndex('by_userId', (q) => q.eq('userId', user._id)).order('desc').take(50),
      ctx.db.query('cashoutRequests').withIndex('by_userId', (q) => q.eq('userId', user._id)).order('desc').take(20)
    ])
    const displayWallets = await Promise.all(wallets.map(async (wallet) => {
      const account = wallet.accountId && await ctx.db.get('accounts', wallet.accountId)
      if (!account) return null
      return {
        accountId: account._id, accountName: account.name, available: wallet.available,
        canRequest: wallet.status === 'active' && canUseAccount(account.status) && account.primaryContact.userId !== null
      }
    }))
    return {
      wallets: displayWallets.filter((wallet) => wallet !== null),
      requests: await Promise.all(requests.map(async (row) => ({
        ...readCashout(row), accountName: (await ctx.db.get('accounts', row.accountId))?.name ?? 'Banker'
      })))
    }
  }
})

export const atMyHouse = query({
  args: { accountId: v.id('accounts'), status: cashoutStatus, paginationOpts: paginationOptsValidator },
  returns: paginationResultValidator(cashoutRow.extend(playerDisplayFields)),
  handler: async (ctx, { accountId, status, paginationOpts }) => {
    await requireAccountManager(ctx, accountId)
    if (!Number.isInteger(paginationOpts.numItems) || paginationOpts.numItems < 1 || paginationOpts.numItems > 50) {
      throw new ConvexError('Invalid cashout page size.')
    }
    const page = await ctx.db.query('cashoutRequests')
      .withIndex('by_accountId_and_status', (q) => q.eq('accountId', accountId).eq('status', status))
      .order('desc')
      .paginate(paginationOpts)
    const player = createPlayerDisplayReader(ctx)
    return { ...page, page: await Promise.all(page.page.map(async (row) => ({ ...readCashout(row), ...await player(row.userId) }))) }
  }
})
