import type { TransactionalConnection } from '@vendure/core'
import { Column, Entity, PrimaryColumn } from 'typeorm'

import { ensure, Gateway } from './gateway'

export interface Price {
    currency: string
    cents: number
    usdCents: number
    rate: string
    date: string
}

@Entity('stapleport_collect_quote')
export class CollectQuote {
    @PrimaryColumn({ type: 'varchar', length: 43 })
    reference!: string

    @Column({ type: 'simple-json' })
    price!: Price
}

export function price(currency: string, cents: number, rate = '1', date = ''): Price {
    ensure(Number.isSafeInteger(cents) && cents > 0 && cents <= 99999999999999)
    if (currency === 'USD') ensure(rate === '1' && date === '')
    else {
        ensure(currency === 'EUR' && typeof rate === 'string' && /^(0|[1-9]\d{0,3})(\.\d{1,12})?$/.test(rate))
        ensure(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) &&
            new Date(date).toISOString().slice(0, 10) === date)
    }
    const [whole, fraction = ''] = rate.split('.')
    const divisor = 10n ** BigInt(fraction.length)
    const usdCents = Number((BigInt(cents) * BigInt(whole + fraction) + divisor - 1n) / divisor)
    ensure(usdCents > 0 && usdCents <= 99999999999999)
    return { currency, cents, usdCents, rate, date }
}

export function samePrice(a: Price, b: Price) {
    return a.currency === b.currency && a.cents === b.cents && a.usdCents === b.usdCents &&
        a.date === b.date && a.rate === b.rate
}

export async function quote(connection: TransactionalConnection, client: Gateway, code: string,
    currency: string, cents: number, existingOnly = false) {
    const reference = client.terms(code, cents).out_trade_no
    const repository = connection.rawConnection.getRepository(CollectQuote)
    let entry = await repository.findOneBy({ reference })
    if (!entry && !existingOnly) {
        let value: Price
        if (currency === 'EUR') {
            const response = await fetch(client.origin + '/fx/eur', {
                method: 'GET', redirect: 'error', signal: AbortSignal.timeout(4500)
            })
            ensure(response.ok)
            const fx = await response.json() as { currency: string, usd: string, date: string }
            ensure(fx.currency === currency && typeof fx.usd === 'string' && typeof fx.date === 'string')
            value = price(currency, cents, fx.usd, fx.date)
            const age = Date.now() - Date.parse(value.date)
            ensure(age >= 0 && age < 5 * 86400000)
        } else value = price(currency, cents)
        await repository.createQueryBuilder().insert().values({ reference, price: value }).orIgnore().execute()
        entry = await repository.findOneBy({ reference })
    }
    ensure(entry && samePrice(entry.price, price(currency, cents, entry.price.rate, entry.price.date)))
    return entry.price
}
