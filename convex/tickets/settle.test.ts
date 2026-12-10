/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { afterEach, expect, test, vi } from 'vitest'
import { GAMES } from '../../src/lib/games'
import { api, internal } from '../_generated/api'
import type { Id } from '../_generated/dataModel'
import { auditWallets } from '../ledger/audit'
import { post } from '../ledger/post'
import { findUserWallet, getPartnerWallets } from '../ledger/wallets'
import { god, godB, member } from '../lib/testIdentities'
import schema from '../schema'
import { SETTLE_BATCH, ticketPrize } from './settle'

const modules = import.meta.glob('/convex/**/*.ts')

const owner = member('owner', 'owner@example.com')
const ana = member('ana', 'ana@example.com')
const importer = { issuer: 'https://securetoken.google.com/lucky-pick-345', subject: 'importer' }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** An active house, Ana playing there with `credits`. */
const setup = async (credits = 1_000) => {
  const t = convexTest(schema, modules)
  const accountId = await t.withIdentity(god).mutation(api.accounts.m.create, {
    name: 'Casa Uno',
    initialCredits: 50_000,
    primaryContact: { name: 'Owner', email: 'owner@example.com' }
  })
  await t.run((ctx) => ctx.db.patch(accountId, { status: 'active' }))
  for (const who of [owner, ana]) await t.withIdentity(who).mutation(api.users.m.ensureCurrent, {})
  await t.withIdentity(ana).mutation(api.users.m.selectBanker, { accountId })
  const anaId = (await t.run(async (ctx) => (await ctx.db.query('users').collect()).find((u) => u.subject === 'ana')))!._id
  await t
    .withIdentity(owner)
    .mutation(api.ledger.m.allocateToPlayer, { accountId, userId: anaId, amount: credits, requestId: 'seed-0000001' })
  return { t, accountId, anaId }
}
type T = Awaited<ReturnType<typeof setup>>['t']

let request = 0
const buy = (t: T, picks: number[][], betType: 1 | 2 | 3 | 4 | 5 | 6 = 6) =>
  t.withIdentity(ana).mutation(api.tickets.m.buy, {
    game: '6/42', betType, cost: 25, picks, requestId: `req-${String(++request).padStart(8, '0')}`
  })

const balances = (t: T, accountId: Id<'accounts'>, anaId: Id<'users'>) =>
  t.run(async (ctx) => {
    const wallets = await ctx.db.query('wallets').collect()
    const player = wallets.find((w) => w.accountId === accountId && w.userId === anaId)!
    const earnings = wallets.find((w) => w.accountId === accountId && w.kind === 'partnerEarnings')
    const float = wallets.find((w) => w.accountId === accountId && w.kind === 'partnerFloat')!
    return { available: player.available, held: player.held, earnings: earnings?.available ?? 0, float: float.available }
  })

/** `2099-11-20` → `11/20/2099`, the form a pasted PCSO row carries. */
const pcsoDate = (date: string) => {
  const [y, m, d] = date.split('-')
  return `${Number(m)}/${Number(d)}/${y}`
}
const importResult = (t: T, date: string, numbers: string, jackpot = '10,000.00') =>
  t.withIdentity(importer).mutation(api.resultsImport.save, { text: `Lotto 6/42\t${numbers}\t${pcsoDate(date)}\t${jackpot}\t0` })

const runScheduled = async (t: T) => {
  await t.finishAllScheduledFunctions(vi.runAllTimers)
}

test('prize rules match the board: jackpot tiers for six-number tickets, all-or-nothing for pick bets', () => {
  const rules = GAMES['6/42']
  const drawn = [1, 2, 3, 4, 5, 6]
  const six = (numbers: number[]) => ticketPrize({ betType: 6, numbers, cost: 25 }, drawn, rules, 10_000)
  expect(six([1, 2, 3, 4, 5, 6])).toEqual({ hits: 6, prize: 10_000 })
  expect(six([1, 2, 3, 4, 5, 40])).toEqual({ hits: 5, prize: rules.secondary[5] })
  expect(six([1, 2, 3, 4, 30, 40])).toEqual({ hits: 4, prize: rules.secondary[4] })
  expect(six([1, 2, 3, 20, 30, 40])).toEqual({ hits: 3, prize: rules.secondary[3] })
  expect(six([1, 2, 10, 20, 30, 40])).toEqual({ hits: 2, prize: 0 })

  expect(ticketPrize({ betType: 2, numbers: [1, 6], cost: 25 }, drawn, rules, 10_000)).toEqual({ hits: 2, prize: Math.round(rules.payout[2] * 25) })
  expect(ticketPrize({ betType: 2, numbers: [1, 7], cost: 25 }, drawn, rules, 10_000)).toEqual({ hits: 1, prize: 0 })
})

test('a manually published draw settles a winning ticket after the Manila draw time', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2099-11-01T00:00:00+08:00'))
  const { t, accountId, anaId } = await setup()
  await buy(t, [[1, 2, 3, 4, 5, 6]])
  const [ticket] = await t.withIdentity(ana).query(api.tickets.q.mine, {})
  const input = { game: 'lotto', date: ticket!.drawDate!, time: null, numbers: '1-2-3-4-5-6', jackpot: '10000', winners: '1' } as const
  const save = () => t.withIdentity(god).mutation(api.resultsImport.saveManual, input)

  vi.setSystemTime(new Date(`${input.date}T20:59:59+08:00`))
  await expect(save()).rejects.toThrow('after the draw time')
  vi.setSystemTime(new Date(`${input.date}T21:00:00+08:00`))
  expect(await save()).toEqual({ added: true })
  await runScheduled(t)
  expect((await t.withIdentity(ana).query(api.tickets.q.mine, {}))[0]).toMatchObject({ status: 'won', prizeWon: 10_000 })
  expect(await balances(t, accountId, anaId)).toEqual({ available: 10_975, held: 0, earnings: 25, float: 39_000 })
})

test('a new result settles every ticket in its draw, moving stakes and prizes through the ledger', async () => {
  vi.useFakeTimers()
  const { t, accountId, anaId } = await setup()
  const playerImageUrl = 'https://example.com/ana.png'
  await t.run((ctx) => ctx.db.patch(anaId, { nickname: 'Ana', imageUrl: playerImageUrl }))
  await buy(t, [[1, 2, 3, 4, 5, 6], [1, 2, 3, 20, 30, 40], [10, 20, 30, 40, 41, 42]])
  await buy(t, [[1, 2]], 2)
  const tickets = await t.withIdentity(ana).query(api.tickets.q.mine, {})
  const drawDate = tickets[0]!.drawDate!
  expect(await balances(t, accountId, anaId)).toEqual({ available: 900, held: 100, earnings: 0, float: 49_000 })
  expect(await t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, { limit: 1 })).toMatchObject([
    { kind: 'ticketHold', amount: -25, balanceAfter: 900 }
  ])

  // A result for another day touches nothing.
  await importResult(t, '2000-01-01', '01-02-03-04-05-06')
  await runScheduled(t)
  expect((await t.withIdentity(ana).query(api.tickets.q.mine, {})).every((ticket) => ticket.status === 'pending')).toBe(true)
  expect(await t.withIdentity(ana).query(api.notifications.q.mine, {})).toEqual([])

  await importResult(t, drawDate, '06-05-04-03-02-01', '10,000.00')
  await runScheduled(t)

  const pick2 = Math.round(GAMES['6/42'].payout[2] * 25)
  const consolation = GAMES['6/42'].secondary[3]
  const settled = new Map((await t.withIdentity(ana).query(api.tickets.q.mine, {})).map((ticket) => [ticket.numbers.join('-'), ticket]))
  expect(settled.get('1-2-3-4-5-6')).toMatchObject({ status: 'won', hits: 6, prizeWon: 10_000 })
  expect(settled.get('1-2-3-20-30-40')).toMatchObject({ status: 'won', hits: 3, prizeWon: consolation })
  expect(settled.get('10-20-30-40-41-42')).toMatchObject({ status: 'lost', hits: 0, prizeWon: null })
  expect(settled.get('1-2')).toMatchObject({ status: 'won', hits: 2, prizeWon: pick2 })

  const drawn = await t.withIdentity(ana).query(api.tickets.q.mine, { drawn: true })
  expect(drawn.map((ticket) => ticket.drawnNumbers)).toEqual(Array.from({ length: 4 }, () => [6, 5, 4, 3, 2, 1]))

  const prizes = 10_000 + consolation + pick2
  expect(await balances(t, accountId, anaId)).toEqual({ available: 900 + prizes, held: 0, earnings: 100, float: 49_000 - prizes })
  expect(await t.run((ctx) => auditWallets(ctx))).toEqual({ total: 0, mismatched: [] })

  const readEarnings = (cursor: string | null) => t.withIdentity(owner).query(api.ledger.q.houseWalletEntries, {
    accountId, wallet: 'earnings', paginationOpts: { cursor, numItems: 1 }
  })
  const recentEarnings = await readEarnings(null)
  expect(recentEarnings.isDone).toBe(false)
  expect(recentEarnings.page).toMatchObject([
    { kind: 'ticketCapture', bucket: 'available', amount: 25, balanceAfter: 100 }
  ])
  expect((await readEarnings(recentEarnings.continueCursor)).page).toMatchObject([
    { kind: 'ticketCapture', bucket: 'available', amount: 25, balanceAfter: 75 }
  ])

  const readPayouts = (cursor: string | null) => t.withIdentity(owner).query(api.ledger.q.houseWinnerPayouts, {
    accountId, paginationOpts: { cursor, numItems: 1 }
  })
  const recentPayouts = await readPayouts(null)
  expect(recentPayouts.isDone).toBe(false)
  expect(recentPayouts.page).toMatchObject([
    { kind: 'ticketCapture', bucket: 'available', amount: -pick2, balanceAfter: 49_000 - prizes, playerName: 'Ana', playerImageUrl, payoutSource: 'float' }
  ])
  expect((await readPayouts(recentPayouts.continueCursor)).page).toMatchObject([
    { kind: 'ticketCapture', bucket: 'available', amount: -consolation }
  ])
  await expect(t.withIdentity(ana).query(api.ledger.q.houseWinnerPayouts, {
    accountId, paginationOpts: { cursor: null, numItems: 1 }
  })).rejects.toThrow('Unauthorized.')

  const floatArgs = { accountId, wallet: 'float', paginationOpts: { cursor: null, numItems: 25 } } as const
  const float = await t.withIdentity(owner).query(api.ledger.q.houseWalletEntries, floatArgs)
  expect(float.page.map(({ kind, amount, balanceAfter }) => [kind, amount, balanceAfter])).toEqual([
    ['ticketCapture', -pick2, 49_000 - prizes],
    ['ticketCapture', -consolation, 39_000 - consolation],
    ['ticketCapture', -10_000, 39_000],
    ['allocate', -1_000, 49_000],
    ['mint', 50_000, 50_000]
  ])
  await expect(t.withIdentity(ana).query(api.ledger.q.houseWalletEntries, floatArgs)).rejects.toThrow('Unauthorized.')
  await expect(t.query(api.ledger.q.houseWalletEntries, floatArgs)).rejects.toThrow('Unauthorized.')

  const movements = await t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, {})
  expect(movements.map(({ kind, amount, balanceAfter }) => [kind, amount, balanceAfter])).toEqual([
    ['ticketCapture', pick2, 900 + prizes],
    ['ticketCapture', consolation, 10_900 + consolation],
    ['ticketCapture', 10_000, 10_900],
    ['ticketHold', -25, 900],
    ['ticketHold', -75, 925],
    ['allocate', 1_000, 1_000]
  ])

  const inbox = await t.withIdentity(ana).query(api.notifications.q.mine, {})
  expect(inbox).toHaveLength(2)
  expect(inbox).toEqual(expect.arrayContaining([
    expect.objectContaining({
      kind: 'ticket-won', accountId, accountName: 'Casa Uno', amount: prizes, readAt: null,
      draw: { game: '6/42', drawDate, tickets: 3 }
    }),
    expect.objectContaining({
      kind: 'draw-result', accountId: null, amount: null, readAt: null,
      draw: { game: '6/42', drawDate, numbers: [6, 5, 4, 3, 2, 1] }
    })
  ]))
  expect(await t.withIdentity(owner).query(api.notifications.q.mine, {})).not.toContainEqual(
    expect.objectContaining({ kind: 'draw-result' })
  )

  // Settling the same draw again changes nothing.
  expect(await t.mutation(internal.tickets.settle.settleDraw, { game: '6/42', drawDate })).toMatchObject({ settled: 0 })
  expect(await balances(t, accountId, anaId)).toEqual({ available: 900 + prizes, held: 0, earnings: 100, float: 49_000 - prizes })
  expect(await t.withIdentity(ana).query(api.notifications.q.mine, {})).toEqual(inbox)
})

test('allocations respect the payout buffer, and a top-up retries a winner the float could not cover', async () => {
  vi.useFakeTimers()
  const { t, accountId, anaId } = await setup()
  const banker = t.withIdentity(owner)
  await expect(t.withIdentity(ana).mutation(api.ledger.m.setPayoutBuffer, { accountId, amount: 1_000 })).rejects.toThrow('Unauthorized.')
  await expect(banker.mutation(api.ledger.m.setPayoutBuffer, { accountId, amount: -1 })).rejects.toThrow('nonnegative whole number')
  await banker.mutation(api.ledger.m.setPayoutBuffer, { accountId, amount: 45_000 })

  const allocate = { accountId, userId: anaId, requestId: 'reserve-0001' }
  await expect(banker.mutation(api.ledger.m.allocateToPlayer, { ...allocate, amount: 4_001 })).rejects.toThrow('can allocate 4,000 credits')
  await banker.mutation(api.ledger.m.allocateToPlayer, { ...allocate, amount: 4_000 })
  await banker.mutation(api.ledger.m.allocateToPlayer, { ...allocate, amount: 4_000 })
  expect(await banker.query(api.ledger.q.playerAtMyHouse, { accountId, userId: anaId })).toMatchObject({ floatAvailable: 0, balance: 5_000 })

  await buy(t, [[1, 2, 3, 4, 5, 6], [10, 20, 30, 40, 41, 42]])
  const drawDate = (await t.withIdentity(ana).query(api.tickets.q.mine, {}))[0]!.drawDate!
  await importResult(t, drawDate, '01-02-03-04-05-06', '46,000.00')
  await runScheduled(t)
  expect(await balances(t, accountId, anaId)).toEqual({ available: 4_950, held: 25, earnings: 25, float: 45_000 })
  expect(await banker.query(api.ledger.q.partnerWallets, { accountId })).toMatchObject({ hasPendingPayouts: true })
  expect((await t.withIdentity(ana).query(api.tickets.q.mine, {})).map(({ status }) => status).sort()).toEqual(['lost', 'pending'])

  const id = await t.withIdentity(god).mutation(api.money.topups.request, { accountId, amount: 1_000, paymentReference: 'FLOAT-1' })
  await t.withIdentity(godB).mutation(api.money.topups.approve, { id })
  await banker.mutation(api.money.topups.claim, { id })
  await runScheduled(t)
  expect(await balances(t, accountId, anaId)).toEqual({ available: 50_950, held: 0, earnings: 50, float: 0 })
  expect(await banker.query(api.ledger.q.partnerWallets, { accountId })).toMatchObject({ hasPendingPayouts: false })
  expect(await t.run((ctx) => auditWallets(ctx))).toEqual({ total: 0, mismatched: [] })
  expect((await t.withIdentity(ana).query(api.tickets.q.mine, {})).map(({ status }) => status).sort()).toEqual(['lost', 'won'])
})

test('the payout history still shows winners paid from earnings before the float change', async () => {
  const { t, accountId, anaId } = await setup()
  await buy(t, [[1]], 1)
  await t.run(async (ctx) => {
    const wallet = (await findUserWallet(ctx, accountId, anaId))!
    const { earnings } = await getPartnerWallets(ctx, accountId)
    const ticket = (await ctx.db.query('tickets').first())!
    await post(ctx, {
      kind: 'ticketCapture', idempotencyKey: `ticket-settle:${ticket._id}`, actorTokenIdentifier: 'system:settlement',
      accountId, ref: null, memo: null,
      legs: [
        { walletId: wallet._id, bucket: 'held', amount: -25 },
        { walletId: earnings._id, bucket: 'available', amount: 25 },
        { walletId: earnings._id, bucket: 'available', amount: -110 },
        { walletId: wallet._id, bucket: 'available', amount: 110 }
      ]
    })
    await ctx.db.patch('tickets', ticket._id, { status: 'won', prizeWon: 110, hits: 1, settledAt: Date.now() })
  })
  const payouts = await t.withIdentity(owner).query(api.ledger.q.houseWinnerPayouts, {
    accountId, paginationOpts: { cursor: null, numItems: 10 }
  })
  expect(payouts.page).toMatchObject([{ payoutSource: 'earnings', amount: -110, balanceAfter: -85 }])
})

test('a large draw notifies once across batches and retries, even before a frozen wallet settles', async () => {
  vi.useFakeTimers()
  const { t, accountId, anaId } = await setup(5_000)
  const count = SETTLE_BATCH + 10
  await buy(t, Array.from({ length: count }, () => [10, 20, 30, 40, 41, 42]))
  const drawDate = (await t.withIdentity(ana).query(api.tickets.q.mine, {}))[0]!.drawDate!

  const walletId = await t.run(async (ctx) => (await ctx.db.query('wallets').collect()).find((w) => w.userId === anaId)!._id)
  await t.run((ctx) => ctx.db.patch(walletId, { status: 'frozen' }))
  await importResult(t, drawDate, '01-02-03-04-05-06')
  await runScheduled(t)
  expect((await t.withIdentity(ana).query(api.tickets.q.mine, {})).every((ticket) => ticket.status === 'pending')).toBe(true)
  const inbox = await t.withIdentity(ana).query(api.notifications.q.mine, {})
  expect(inbox).toEqual([
    expect.objectContaining({ kind: 'draw-result', draw: { game: '6/42', drawDate, numbers: [1, 2, 3, 4, 5, 6] } })
  ])

  await t.run((ctx) => ctx.db.patch(walletId, { status: 'active' }))
  await t.mutation(internal.tickets.settle.settleDraw, { game: '6/42', drawDate })
  await runScheduled(t)
  const mine = await t.withIdentity(ana).query(api.tickets.q.mine, {})
  expect(mine).toHaveLength(count)
  expect(mine.every((ticket) => ticket.status === 'lost')).toBe(true)
  expect(await t.withIdentity(ana).query(api.notifications.q.mine, {})).toEqual(inbox)
  expect(await balances(t, accountId, anaId)).toEqual({ available: 5_000 - count * 25, held: 0, earnings: count * 25, float: 45_000 })
  expect(await t.withIdentity(ana).query(api.ledger.q.myLedgerHistory, { limit: 1 })).toMatchObject([
    { kind: 'ticketHold', amount: -count * 25, balanceAfter: 5_000 - count * 25 }
  ])
})
