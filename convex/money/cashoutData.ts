import { v } from 'convex/values'

export const cashoutStatus = v.union(
  v.literal('pending'),
  v.literal('approved'),
  v.literal('rejected'),
  v.literal('paid')
)

export const cashoutRequestFields = {
  userId: v.id('users'),
  accountId: v.id('accounts'),
  walletId: v.id('wallets'),
  requestId: v.string(),
  amount: v.number(),
  status: cashoutStatus,
  floatCreditTxnId: v.optional(v.id('ledgerTransactions')),
  approvedBy: v.optional(v.string()),
  approvedAt: v.optional(v.number()),
  closedBy: v.optional(v.string()),
  closedAt: v.optional(v.number())
}
