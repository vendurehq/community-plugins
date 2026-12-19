import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

type Fields = Record<string, string>

export interface Terms {
    out_trade_no: string
    money: string
    name: string
    type: string
    pid: string
}

export function ensure(value: unknown): asserts value {
    if (!value) throw new Error('Collect validation failed')
}

function endpoint(value: string) {
    const url = new URL(value)
    ensure(url.protocol === 'https:' && !url.port && !url.username && !url.password &&
        url.href === value && !/[?&#]/.test(value) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) &&
        !/\.(localhost|local|internal)$/.test(url.hostname))
    return url
}

function signature(fields: Fields, key: string) {
    const payload = Object.keys(fields).sort()
        .filter(k => k !== 'sign' && k !== 'sign_type' && fields[k] !== '')
        .map(k => k + '=' + fields[k]).join('&')
    return createHash('md5').update(payload + key).digest('hex')
}

export function gateway(env: NodeJS.ProcessEnv = process.env) {
    const { EPAY_NETWORK: network, EPAY_ORIGIN: origin = '', EPAY_PID: pid = '',
        EPAY_KEY: key = '', EPAY_NOTIFY_URL: notify = '', EPAY_RETURN_URL: back = '' } = env
    ensure(network === 'bsc' || network === 'sp-testnet')
    ensure(endpoint(origin + '/').origin === origin && endpoint(notify).href !== endpoint(back).href)
    ensure(/^[1-9]\d{0,11}$/.test(pid) && /^[!-~]{32,128}$/.test(key))
    const type = network === 'bsc' ? 'usdt' : 'usdsp'
    const currency = type.toUpperCase()

    async function post(path: string, fields: Fields) {
        const body = new URLSearchParams({ ...fields, sign_type: 'MD5', sign: signature(fields, key) })
        const response = await fetch(origin + path, {
            method: 'POST', body, redirect: 'error',
            signal: AbortSignal.timeout(path === '/api.php' ? 4500 : 30000)
        })
        ensure(response.ok)
        const data = await response.json() as Record<string, unknown>
        ensure(data.code === 1)
        return data
    }

    function terms(code: string, cents: number): Terms {
        ensure(typeof code === 'string' && code.length && Number.isSafeInteger(cents) &&
            cents > 0 && cents <= 99999999999999)
        return {
            out_trade_no: 'vd-' + createHash('sha256').update(code).digest('hex').slice(0, 40),
            name: 'Vendure ' + currency + ' checkout',
            money: Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0'),
            pid, type
        }
    }

    async function query(expected: Terms, trade: string) {
        const data = await post('/api.php', {
            act: 'order', pid, trade_no: trade, out_trade_no: expected.out_trade_no
        })
        ensure(data.trade_no === trade && data.out_trade_no === expected.out_trade_no &&
            data.pid === Number(pid) && data.name === expected.name && data.money === expected.money &&
            data.type === type && data.currency === currency && data.network === network && data.param === '')
        return data
    }

    async function create(expected: Terms, clientip: string) {
        ensure(isIP(clientip))
        const data = await post('/mapi.php', { ...expected, clientip, notify_url: notify, return_url: back })
        ensure(typeof data.trade_no === 'string' && /^[0-9a-f]{32}$/.test(data.trade_no))
        ensure(typeof data.payurl === 'string' && data.payurl.startsWith(origin + '/pay/') &&
            /^[0-9a-f]{32}$/.test(data.payurl.slice(origin.length + 5)))
        const invoice = await query(expected, data.trade_no)
        ensure(invoice.status === 0 && invoice.collect_status === 'pending')
        return { trade: data.trade_no, url: data.payurl }
    }

    function verify(raw: string) {
        ensure(network === 'bsc' && raw.length <= 8192)
        const fields: Fields = Object.create(null)
        const allowed = ['pid','trade_no','out_trade_no','type','money','name','trade_status','sign','sign_type']
        for (const [k, v] of new URLSearchParams(raw)) {
            ensure(allowed.includes(k) && !(k in fields) && v && ![...v].some(c => c.charCodeAt(0) < 32 || /[&\x7f\ufffd]/.test(c)))
            fields[k] = v
        }
        ensure(Object.keys(fields).length === allowed.length && fields.pid === pid && fields.type === type &&
            fields.trade_status === 'TRADE_SUCCESS' && fields.sign_type === 'MD5' &&
            /^[0-9a-f]{32}$/.test(fields.trade_no) && /^vd-[0-9a-f]{40}$/.test(fields.out_trade_no) &&
            /^[0-9a-f]{32}$/.test(fields.sign) &&
            timingSafeEqual(Buffer.from(fields.sign), Buffer.from(signature(fields, key))))
        return fields
    }

    return { network, currency, origin, terms, create, verify, query }
}

export type Gateway = ReturnType<typeof gateway>
