import type { Price } from './pricing'
import { LanguageCode, PaymentMethodHandler, UserInputError } from '@vendure/core'

import { ensure, Gateway } from './gateway'


export const methodCode = 'stapleport-collect'
export const verified = new WeakSet<object>()
export const approved = new WeakMap<object, string>()

export function makeHandler(client: Gateway, bind: (code: string, currency: string, cents: number) => Promise<Price>) {
    return new PaymentMethodHandler({
        code: methodCode,
        description: [{ languageCode: LanguageCode.en, value: client.network === 'bsc'
            ? 'Stapleport Collect · BSC USDT (1:1 USD)'
            : 'Stapleport Collect · Test USDSP (no settlement)' }],
        args: {},
        async createPayment(ctx, order, amount, _args, _metadata, method) {
            try {
                ensure(method.code === methodCode && ['USD', 'EUR'].includes(order.currencyCode) &&
                    order.state === 'ArrangingPayment' && amount === order.totalWithTax &&
                    !order.payments.some(p => p.method === methodCode || !['Error', 'Cancelled', 'Declined'].includes(p.state)))
                const price = await bind(order.code, order.currencyCode, amount)
                const terms = client.terms(order.code, price.usdCents)
                const { url, trade } = await client.create(terms, ctx.req?.ip ?? '')
                return {
                    state: 'CollectPending' as const,
                    amount,
                    transactionId: trade,
                    metadata: {
                        terms, price, origin: client.origin, channelId: ctx.channelId,
                        public: { url, price, amount: terms.money, network: client.network, currency: client.currency }
                    }
                }
            } catch {
                throw new UserInputError('Collect checkout unavailable. Check existing payments before retrying.')
            }
        },
        settlePayment(ctx, order, payment) {
            if (client.network !== 'bsc' || payment.state !== 'CollectPending' ||
                approved.get(ctx) !== payment.transactionId || order.currencyCode !== payment.metadata.price.currency ||
                payment.amount !== order.totalWithTax || order.state !== 'ArrangingPayment') {
                throw new UserInputError('Collect requires a verified BSC notification')
            }
            verified.add(payment)
            return { success: true as const }
        }
    })
}
