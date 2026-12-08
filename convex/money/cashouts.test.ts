/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { expect, test } from 'vitest'
import { api } from '../_generated/api'
import { auditWallets } from '../ledger/audit'
import { god, member } from '../lib/testIdentities'
import schema from '../schema'

const modules = import.meta.glob('/convex/**/*.ts')
const bankerIdentity = member('banker', 'banker@example.test')
const playerIdentity = member('player', 'player@example.test')
const otherIdentity = member('other', 'other@example.test')

async function setup() {
  const t = convexTest(schema, modules)
  const banker = t.withIdentity(bankerIdentity)
  const player = t.withIdentity(playerIdentity)
  const other = t.withIdentity(otherIdentity)
  const accountId = await t.withIdentity(god).mutation(api.accounts.m.create, {
    name: 'Test Banker', initialCredits: 5_000,
    primaryContact: { name: 'Banker', email: 'banker@example.test' }
  })
  await t.run((ctx) => ctx.db.patch('accounts', accountId, { status: 'active' }))
  for (const client of [banker, player, other]) await client.mutation(api.users.m.ensureCurrent, {})
  await player.mutation(api.users.m.selectBanker, { accountId })
  const userId = (await player.query(api.users.q.current, {}))!._id
  await banker.mutation(api.ledger.m.allocateToPlayer, { accountId, userId, amount: 100, requestId: 'allocation-1' })
  return { t, banker, player, other, accountId }
}

test('validates wallet ownership and amount, and atomically holds and notifies once per request', async () => {
  const { t, banker, player, other, accountId } = await setup()
  const request = { accountId, amount: 100, requestId: 'cashout-100' }
  for (const amount of [0, -5, 1.5, Infinity, 101]) {
    await expect(player.mutation(api.money.cashouts.request, { ...request, amount })).rejects.toThrow()
  }
  await expect(t.mutation(api.money.cashouts.request, request)).rejects.toThrow('Sign in')
  await expect(other.mutation(api.money.cashouts.request, request)).rejects.toThrow('don’t have a wallet')
  expect(await banker.query(api.notifications.q.mine, {})).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'cashout-requested' })]))
  expect((await player.query(api.money.cashouts.mine, {})).requests).toEqual([])

  const id = await player.mutation(api.money.cashouts.request, request)
  expect(await player.mutation(api.money.cashouts.request, request)).toBe(id)
  await expect(player.mutation(api.money.cashouts.request, { ...request, requestId: 'cashout-200' })).rejects.toThrow('available balance')
  await expect(player.mutation(api.money.cashouts.request, { ...request, amount: 50 })).rejects.toThrow('different details')
  expect(await player.query(api.ledger.q.myWallet, {})).toMatchObject({ available: 0, held: 100 })
  expect(await player.query(api.money.cashouts.mine, {})).toMatchObject({ requests: [{ id, status: 'pending' }] })
  expect(await other.query(api.money.cashouts.mine, {})).toEqual({ wallets: [], requests: [] })
  const alerts = (await banker.query(api.notifications.q.mine, {})).filter(({ kind }) => kind === 'cashout-requested')
  expect(alerts).toMatchObject([{ accountId, amount: 100, readAt: null }])
  expect(await player.query(api.notifications.q.mine, {})).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'cashout-requested' })]))

  const args = { accountId, status: 'pending', paginationOpts: { cursor: null, numItems: 10 } } as const
  expect((await banker.query(api.money.cashouts.atMyHouse, args)).page).toMatchObject([{ id, amount: 100 }])
  await expect(other.query(api.money.cashouts.atMyHouse, args)).rejects.toThrow('Unauthorized.')
})

test('only the banker may review, and each terminal decision moves the reserved credits once', async () => {
  const { t, banker, player, other, accountId } = await setup()
  const id = await player.mutation(api.money.cashouts.request, { accountId, amount: 60, requestId: 'cashout-120' })
  const approve = { id, decision: 'approved' } as const
  const pay = { id, decision: 'paid' } as const
  await expect(other.mutation(api.money.cashouts.review, approve)).rejects.toThrow('Unauthorized.')
  await expect(player.mutation(api.money.cashouts.review, approve)).rejects.toThrow('Unauthorized.')
  await expect(banker.mutation(api.money.cashouts.review, pay)).rejects.toThrow('pending')
  const holdTxn = await t.run((ctx) => ctx.db.query('ledgerTransactions').withIndex('by_idempotencyKey', (q) => q.eq('idempotencyKey', `cashout-hold:${id}`)).unique())
  await expect(t.withIdentity(god).mutation(api.ledger.m.reverseTransaction, { txnId: holdTxn!._id, memo: 'Test' })).rejects.toThrow('cashout request')

  await banker.mutation(api.money.cashouts.review, approve)
  expect(await player.query(api.ledger.q.myWallet, {})).toMatchObject({ available: 40, held: 60 })
  await banker.mutation(api.money.cashouts.review, pay)
  await banker.mutation(api.money.cashouts.review, pay)
  await expect(banker.mutation(api.money.cashouts.review, { id, decision: 'rejected' })).rejects.toThrow('paid')
  expect(await player.query(api.ledger.q.myWallet, {})).toMatchObject({ available: 40, held: 0 })
  expect(await banker.query(api.ledger.q.partnerWallets, { accountId })).toMatchObject({ float: { available: 4_900 }, earnings: { available: 0 } })

  const anotherId = await player.mutation(api.money.cashouts.request, { accountId, amount: 40, requestId: 'cashout-130' })
  await banker.mutation(api.money.cashouts.review, { id: anotherId, decision: 'rejected' })
  await banker.mutation(api.money.cashouts.review, { id: anotherId, decision: 'rejected' })
  expect(await player.query(api.ledger.q.myWallet, {})).toMatchObject({ available: 40, held: 0 })
  expect(await player.query(api.money.cashouts.mine, {})).toMatchObject({ requests: [{ id: anotherId, status: 'rejected' }, { id, status: 'paid' }] })
  expect(await t.run((ctx) => auditWallets(ctx))).toEqual({ total: 0, mismatched: [] })
})
