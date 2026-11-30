/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { expect, test } from 'vitest'
import type { AccountStatus } from '../../src/lib/accounts/accounts'
import { api } from '../_generated/api'
import type { Id } from '../_generated/dataModel'
import { god, member, staff } from '../lib/testIdentities'
import schema from '../schema'
import { post } from './post'
import { getSystemWallet } from './wallets'

// A root-absolute glob: `../**/*.ts` keys this directory's own files as `./x.ts`, which convex-test cannot place.
const modules = import.meta.glob('/convex/**/*.ts')

const ana = member('ana', 'ana@example.com')
const ben = member('ben', 'ben@example.com')
const cat = member('cat', 'cat@example.com')

/** Ana and Ben have user rows; Cat is signed in but has never been seen, so she has no row. */
const setup = async () => {
  const t = convexTest(schema, modules)
  for (const who of [ana, ben]) await t.withIdentity(who).mutation(api.users.m.ensureCurrent, {})
  const userId = async (who: typeof ana) => (await t.withIdentity(who).query(api.users.q.current, {}))!._id
  return { t, anaId: await userId(ana), benId: await userId(ben) }
}

type Harness = Awaited<ReturnType<typeof setup>>['t']

const insertUserWallet = (t: Harness, userId: Id<'users'>) =>
  t.run((ctx) =>
    ctx.db.insert('wallets', {
      kind: 'user',
      accountId: null,
      userId,
      systemKey: null,
      available: 0,
      held: 0,
      floor: 0,
      status: 'active',
      createdAt: 1,
      updatedAt: 1
    })
  )

/** Credits a user wallet from issuance, one transaction per amount, oldest first. */
const credit = (t: Harness, walletId: Id<'wallets'>, amounts: number[], memoFor: (n: number) => string | null = () => null) =>
  t.run(async (ctx) => {
    const issuance = await getSystemWallet(ctx, 'issuance')
    for (const [i, n] of amounts.entries()) {
      await post(ctx, {
        kind: 'mint',
        idempotencyKey: `my-reads:${walletId}:${i}`,
        actorTokenIdentifier: god.tokenIdentifier,
        accountId: null,
        ref: null,
        memo: memoFor(n),
        legs: [
          { walletId: issuance._id, bucket: 'available', amount: -n },
          { walletId, bucket: 'available', amount: n }
        ]
      })
    }
  })

test('myWallet is null when signed out and null before a wallet exists', async () => {
  const { t } = await setup()

  expect(await t.query(api.ledger.q.myWallet, {})).toBeNull()
  // Ana has a user row but has never been allocated credits.
  expect(await t.withIdentity(ana).query(api.ledger.q.myWallet, {})).toBeNull()
  // Cat is signed in with no user row at all.
  expect(await t.withIdentity(cat).query(api.ledger.q.myWallet, {})).toBeNull()
})

test("myWallet returns the caller's own user wallet once allocated", async () => {
  const { t, anaId } = await setup()
  const walletId = await insertUserWallet(t, anaId)
  await credit(t, walletId, [40])

  const wallet = await t.withIdentity(ana).query(api.ledger.q.myWallet, {})
  expect(wallet).toMatchObject({ _id: walletId, kind: 'user', userId: anaId, available: 40 })
})

test("myWallet never returns another user's wallet", async () => {
  const { t, anaId, benId } = await setup()
  const anaWallet = await insertUserWallet(t, anaId)
  await credit(t, anaWallet, [40])

  // Ben has no wallet of his own, and Ana's is not his to see.
  expect(await t.withIdentity(ben).query(api.ledger.q.myWallet, {})).toBeNull()

  const benWallet = await insertUserWallet(t, benId)
  const seen = await t.withIdentity(ben).query(api.ledger.q.myWallet, {})
  expect(seen?._id).toBe(benWallet)
  expect(seen?._id).not.toBe(anaWallet)
  expect((await t.withIdentity(ana).query(api.ledger.q.myWallet, {}))?._id).toBe(anaWallet)
})

test('myWallet returns the oldest wallet when a user holds two', async () => {
  const { t, anaId } = await setup()
  // `findMyWallet` takes `.first()` on `by_userId` on purpose, while
  // `balanceForCurrentUser` four lines above it takes `.unique()` on a
  // different index. Tidying the two to agree would throw a ConvexError
  // straight into the profile's hero tile, so the choice is pinned here.
  const older = await insertUserWallet(t, anaId)
  const newer = await insertUserWallet(t, anaId)

  const wallet = await t.withIdentity(ana).query(api.ledger.q.myWallet, {})
  expect(wallet?._id).toBe(older)
  expect(wallet?._id).not.toBe(newer)
})

test('myLedgerHistory is empty when signed out or without a wallet', async () => {
  const { t, benId } = await setup()
  // Someone else's wallet carries entries, so an empty result is not just an empty ledger.
  const benWallet = await insertUserWallet(t, benId)
  await credit(t, benWallet, [10, 20])
  expect(await t.withIdentity(ben).query(api.ledger.q.myLedgerHistory, {})).toHaveLength(2)

  expect(await t.query(api.ledger.q.myLedgerHistory, {})).toEqual([])
  expect(await t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, {})).toEqual([])
  expect(await t.withIdentity(cat).query(api.ledger.q.myLedgerHistory, {})).toEqual([])
})

test("myLedgerHistory returns the caller's activities newest first with kind and memo", async () => {
  const { t, anaId, benId } = await setup()
  const anaWallet = await insertUserWallet(t, anaId)
  const benWallet = await insertUserWallet(t, benId)
  await credit(t, anaWallet, [10, 20, 30], (n) => (n === 20 ? null : `grant ${n}`))
  await credit(t, benWallet, [999], () => 'not ana')

  const history = await t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, {})
  expect(history.map((e) => [e.amount, e.balanceAfter, e.kind, e.memo])).toEqual([
    [30, 60, 'mint', 'grant 30'],
    [20, 30, 'mint', null],
    [10, 10, 'mint', 'grant 10']
  ])
  for (const entry of history) {
    expect(Object.keys(entry).sort()).toEqual(['_id', 'amount', 'balanceAfter', 'createdAt', 'kind', 'memo'])
  }
  expect(history.map((e) => e.memo)).not.toContain('not ana')
})

test('myLedgerHistory clamps limit and caps at the history limit', async () => {
  const { t, anaId } = await setup()
  const walletId = await insertUserWallet(t, anaId)
  // 25 entries, so the cap of 20 is the thing that bounds the result.
  await credit(t, walletId, Array.from({ length: 25 }, (_, i) => i + 1))
  const read = (limit?: number) => t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, limit === undefined ? {} : { limit })

  expect(await read()).toHaveLength(20)
  expect(await read(500)).toHaveLength(20)
  expect(await read(5)).toHaveLength(5)
  expect(await read(0)).toHaveLength(1)
  expect(await read(-3)).toHaveLength(1)
  expect(await read(2.9)).toHaveLength(2)
  expect(await read(NaN)).toHaveLength(20)
  // Newest first: the limit trims the old end, not the new one.
  expect((await read(3)).map((e) => e.amount)).toEqual([25, 24, 23])
})

test('myHouseOverview scopes balances, players and Manila sales periods to the caller’s houses', async () => {
  const { t, anaId, benId } = await setup()
  const catId = await t.withIdentity(cat).mutation(api.users.m.ensureCurrent, {})
  const house = async (name: string, contact: typeof ana, status: AccountStatus) => {
    const accountId = await t.withIdentity(god).mutation(api.accounts.m.create, {
      name,
      primaryContact: { name: contact.subject, email: `${contact.subject}@example.com` }
    })
    await t.run(async (ctx) => {
      const account = (await ctx.db.get(accountId))!
      await ctx.db.patch(accountId, { status, primaryContact: { ...account.primaryContact, tokenIdentifier: contact.tokenIdentifier } })
    })
    return accountId
  }
  const active = await house('Active House', ana, 'active')
  const confirmed = await house('Confirmed House', ana, 'confirmed')
  const suspended = await house('Suspended House', ana, 'suspended')
  const other = await house('Other House', ben, 'active')

  await t.run(async (ctx) => {
    // Ben's remaining wallet at Active House still counts after he switches.
    await ctx.db.patch(benId, { selectedAccountId: other })
    await ctx.db.patch(anaId, { selectedAccountId: active })
    await ctx.db.patch(catId, { selectedAccountId: confirmed })
    for (const { accountId, userId, available, held } of [
      { accountId: active, userId: benId, available: 80, held: 20 },
      { accountId: confirmed, userId: anaId, available: 40, held: 0 },
      { accountId: suspended, userId: anaId, available: 500, held: 0 },
      { accountId: other, userId: benId, available: 1000, held: 0 }
    ]) {
      await ctx.db.insert('wallets', {
        kind: 'user', accountId, userId, systemKey: null, available, held,
        floor: 0, status: 'active', createdAt: 1, updatedAt: 1
      })
    }
    const float = (await ctx.db.query('wallets')
      .withIndex('by_accountId_and_kind', (q) => q.eq('accountId', active).eq('kind', 'partnerFloat'))
      .unique())!
    await ctx.db.patch(float._id, { available: 2000 })

    const buy = (accountId: Id<'accounts'>, date: string, cost: number, status: 'pending' | 'won' | 'lost' = 'pending') => ctx.db.insert('tickets', {
      accountId, userId: anaId, createdAt: Date.parse(date), cost, status,
      game: '6/42', betType: 3, numbers: [1, 2, 3], hits: 0
    })
    await buy(active, '2026-11-29T15:59:59.999Z', 100)
    await buy(confirmed, '2026-11-29T16:00:00Z', 25) // Monday in Manila
    await buy(active, '2026-11-30T15:59:59.999Z', 30, 'lost')
    await buy(active, '2026-11-30T16:00:00Z', 40, 'won') // December 1 in Manila
    await buy(confirmed, '2026-12-01T01:00:00Z', 50)
    await buy(active, '2026-12-01T16:00:00Z', 60) // December 2 in Manila
    await buy(active, '2026-12-06T16:00:00Z', 70)
    await buy(active, '2026-12-07T16:00:00Z', 80)
    await buy(suspended, '2026-12-01T01:00:00Z', 500)
    await buy(other, '2026-12-01T01:00:00Z', 1000)
  })

  const dayStart = Date.parse('2026-11-30T16:00:00Z')
  const overview = await t.withIdentity(ana).query(api.ledger.q.myHouseOverview, { dayStart })
  expect(overview).toEqual({
    houseCount: 2, housesPartial: false, circulatingCredits: 140, creditsPartial: false, playerCount: 2, playersPartial: false,
    sales: {
      today: { sales: 90, tickets: 2, partial: false },
      week: { sales: 145, tickets: 4, partial: false },
      month: { sales: 90, tickets: 2, partial: false }
    }
  })
  const nextWeek = await t.withIdentity(ana).query(api.ledger.q.myHouseOverview, { dayStart: Date.parse('2026-12-07T16:00:00Z') })
  expect(nextWeek.sales).toEqual({
    today: { sales: 80, tickets: 1, partial: false },
    week: { sales: 150, tickets: 2, partial: false },
    month: { sales: 300, tickets: 5, partial: false }
  })

  expect(await t.withIdentity(ben).query(api.ledger.q.myHouseOverview, { dayStart })).toMatchObject({
    houseCount: 1, circulatingCredits: 1000, playerCount: 1, sales: { today: { sales: 1000, tickets: 1 } }
  })
  const staffOverview = await t.withIdentity(staff).query(api.ledger.q.myHouseOverview, { dayStart })
  expect(staffOverview).toMatchObject({ houseCount: 0, circulatingCredits: 0, playerCount: 0 })
  expect(Object.values(staffOverview.sales)).toEqual(Array(3).fill({ sales: 0, tickets: 0, partial: false }))

  await expect(t.query(api.ledger.q.myHouseOverview, { dayStart })).rejects.toThrow('Unauthorized.')
  await expect(t.withIdentity(ana).query(api.ledger.q.myHouseOverview, { dayStart: dayStart + 1 })).rejects.toThrow('Expected the start of a Manila calendar day.')
})
