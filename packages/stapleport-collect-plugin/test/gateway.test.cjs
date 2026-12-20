const assert = require('node:assert/strict')
const { randomBytes } = require('node:crypto')
const test = require('node:test')
const { gateway } = require('../dist/gateway')
const { makeHandler, methodCode } = require('../dist/handler')

const { price } = require('../dist/pricing')
const env = {
    EPAY_NETWORK: 'sp-testnet', EPAY_PID: '101', EPAY_KEY: randomBytes(32).toString('hex'),
    EPAY_ORIGIN: 'https://payments.example.org',
    EPAY_NOTIFY_URL: 'https://store.example.org/stapleport-collect/notify',
    EPAY_RETURN_URL: 'https://store.example.org/stapleport-collect/return'
}
const client = gateway(env)
const terms = client.terms('ORDER-1', 101)
const trade = 'a'.repeat(32)
const url = env.EPAY_ORIGIN + '/pay/' + 'c'.repeat(32)
const method = { code: methodCode }
const ctx = { req: { ip: '127.0.0.1' }, channelId: 1 }
const order = { code: 'ORDER-1', currencyCode: 'USD', totalWithTax: 101, state: 'ArrangingPayment', payments: [] }

test('HTTPS configuration and exact integer USD cents', () => {
    for (const origin of ['http://payments.example.org', env.EPAY_ORIGIN + '/', env.EPAY_ORIGIN + '/extra',
        'https://payments.localhost', 'https://user@payments.example.org']) {
        assert.throws(() => gateway({ ...env, EPAY_ORIGIN: origin }))
    }
    assert.throws(() => gateway({ ...env, EPAY_RETURN_URL: env.EPAY_NOTIFY_URL }))
    assert.throws(() => gateway({ ...env, EPAY_NETWORK: 'mainnet' }))
    for (const n of [0, -1, 100.1, NaN, 100000000000000]) assert.throws(() => client.terms(order.code, n))
    assert.equal(client.terms(order.code, 1).money, '0.01')
    assert.equal(client.terms(order.code, 99999999999999).money, '999999999999.99')
    assert.equal(client.terms(order.code, 1).out_trade_no, terms.out_trade_no)
})

test('SP 78756 checkout stays pending and never authorizes settlement', async t => {
    const handler = makeHandler(client, async (_, currency, cents) => price(currency, cents))
    let count = 0
    t.mock.method(global, 'fetch', async (target, init) => {
        count++
        const p = Object.fromEntries(init.body)
        assert.equal(p.out_trade_no, terms.out_trade_no)
        if (target === env.EPAY_ORIGIN + '/mapi.php') {
            assert.equal(p.type, 'usdsp')
            assert.equal(p.money, '1.01')
            return Response.json({ code: 1, trade_no: trade, payurl: url })
        }
        assert.equal(target, env.EPAY_ORIGIN + '/api.php')
        assert.equal(p.trade_no, trade)
        return Response.json({ ...terms, trade_no: trade, pid: 101, currency: 'USDSP', network: 'sp-testnet',
            param: '', code: 1, status: 0, collect_status: 'pending' })
    })
    for (const [patch, amount] of [[{ currencyCode: 'GBP' }, 101], [{ state: 'PaymentSettled' }, 101], [{}, 100]]) {
        await assert.rejects(handler.createPayment(ctx, { ...order, ...patch }, amount, [], {}, method))
    }
    assert.equal(count, 0)
    const payment = await handler.createPayment(ctx, order, 101, [], {}, method)
    assert.equal(count, 2)
    assert.equal(payment.state, 'CollectPending')
    assert.deepEqual(payment.metadata.public, { price: price('USD', 101), amount: '1.01', network: 'sp-testnet', currency: 'USDSP', url })
    assert.throws(() => client.verify('trade_status=TRADE_SUCCESS'))
    await assert.rejects(async () => handler.settlePayment(ctx, order, payment, [], method))
})

test('untrusted checkout origins and malformed links are rejected', async t => {
    let payurl
    t.mock.method(global, 'fetch', async () => Response.json({ code: 1, trade_no: trade, payurl }))
    for (payurl of [url + '?next=evil', url.replace('org/', 'org.evil/'), url.replace('https:', 'http:'),
        url.replace('/pay/', '/pay/../'), url + '/']) {
        await assert.rejects(client.create(terms, '127.0.0.1'))
    }
})

test('EUR quotes round up and persist unchanged across retries and rate changes', async t => {
    const { DataSource } = require('typeorm')
    const { quote, CollectQuote } = require('../dist/pricing')
    const rawConnection = await new DataSource({ type: 'sqljs', entities: [CollectQuote], synchronize: true }).initialize()
    t.after(() => rawConnection.destroy())
    const load = (id, currency = 'EUR', cents = 100) => quote({ rawConnection }, client, id, currency, cents)
    let calls = 0
    const today = new Date().toISOString().slice(0, 10)
    let data
    t.mock.method(global, 'fetch', async (endpoint, init) => {
        calls++
        assert.equal(endpoint, env.EPAY_ORIGIN + '/fx/eur')
        assert.ok(init.signal instanceof AbortSignal)
        if (!data) throw new DOMException('timeout', 'TimeoutError')
        return Response.json(data)
    })
    assert.equal((await load('USD', 'USD')).usdCents, 100)
    assert.equal(calls, 0)
    await assert.rejects(load('EUR'))
    for (const invalid of [{ usd: 1.1 }, { usd: '0' }, { usd: '-1' }, { usd: '1e5' }, { currency: 'GBP' },
        { date: '2020-12-01' }, { date: '2000-02-31' }, { date: '3000-10-01' }]) {
        data = { currency: 'EUR', usd: '1.1723', date: today, ...invalid }
        await assert.rejects(load('EUR'))
    }
    data = { currency: 'EUR', usd: '1.1723', date: today }
    const saved = await load('EUR')
    assert.equal(saved.usdCents, 118)
    const before = calls
    data.usd = '2'
    assert.deepEqual(await load('EUR'), saved)
    await assert.rejects(load('EUR', 'USD'))
    await assert.rejects(load('EUR', 'EUR', 101))
    assert.equal(calls, before)
    assert.equal((await load('EUR2')).usdCents, 200)
    assert.equal(price('EUR', 1, '1.000000000001', today).usdCents, 2)
    assert.equal(price('EUR', 10000, '1.1723', today).usdCents, 11723)
})
