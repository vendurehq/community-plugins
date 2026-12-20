import {
    LanguageCode, OrderProcess, OrderService, PaymentMethodEligibilityChecker, PaymentProcess,
    PluginCommonModule, TransactionalConnection, VendurePlugin
} from '@vendure/core'

import { gateway } from './gateway'
import { makeHandler, methodCode, verified } from './handler'
import { CollectQuote, quote } from './pricing'
import { CollectController, lockOrder } from './settlement'

const eligible = new PaymentMethodEligibilityChecker({
    code: 'stapleport-usd-eur',
    description: [{ languageCode: LanguageCode.en, value: 'Stapleport Collect · USD and EUR' }],
    args: {},
    check: (_ctx, order) => ['USD', 'EUR'].includes(order.currencyCode) && order.totalWithTax > 0
})

let connection: TransactionalConnection
let orders: OrderService

const processPayments: PaymentProcess<'CollectPending'> = {
    transitions: {
        Created: { to: ['CollectPending'] },
        CollectPending: { to: ['Settled', 'Cancelled'] }
    },
    init(injector) {
        connection = injector.get(TransactionalConnection)
        orders = injector.get(OrderService)
    },
    async onTransitionStart(from, to, { ctx, order, payment }) {
        if (from === 'CollectPending' && to === 'Settled' && !verified.has(payment)) {
            return 'A verified Collect payment is required'
        }
        if (to !== 'CollectPending') return
        if (payment.method !== methodCode || from !== 'Created') return 'Invalid Collect payment'
        const current = await lockOrder(connection, ctx, order.id)
        const existing = await orders.getOrderPayments(ctx, order.id)
        if (!current.active || current.state !== 'ArrangingPayment' || current.currencyCode !== payment.metadata.price.currency ||
            current.totalWithTax !== payment.amount ||
            existing.some(p => p.method === methodCode || !['Declined', 'Error', 'Cancelled'].includes(p.state))) {
            return 'Checkout changed. Review the existing payment.'
        }
    }
}

const processOrders: OrderProcess<string> = {
    async onTransitionStart(from, to, { ctx, order }) {
        if (from !== 'ArrangingPayment' || to !== 'AddingItems') return
        const payments = await orders.getOrderPayments(ctx, order.id)
        if (payments.some(p => p.state === 'CollectPending')) return 'Resolve the pending Collect payment first'
    }
}

@VendurePlugin({
    imports: [PluginCommonModule],
    controllers: [CollectController],
    entities: [CollectQuote],
    compatibility: '^3.6.0-0',
    configuration(config) {
        const db = config.dbConnectionOptions.type
        if (db !== 'postgres' && !(db === 'sqljs' && process.env.NODE_TEST_CONTEXT)) throw new Error('Collect requires PostgreSQL or isolated SQL.js tests')
        const options = config.paymentOptions
        const client = gateway()
        options.paymentMethodHandlers.push(makeHandler(client,
            (code, currency, cents) => quote(connection, client, code, currency, cents)))
        options.paymentMethodEligibilityCheckers = [...(options.paymentMethodEligibilityCheckers ?? []), eligible]
        options.process = [...(options.process ?? []), processPayments]
        config.orderOptions.process = [...(config.orderOptions.process ?? []), processOrders]
        return config
    }
})
export class StapleportCollectPlugin {}

declare module '@vendure/core' {
    interface PaymentStates {
        CollectPending: never
    }
}
