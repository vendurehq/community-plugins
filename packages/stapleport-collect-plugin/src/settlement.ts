import { Controller, Get, Header, Req, Res } from '@nestjs/common'
import {
    Order, OrderService, Payment, RequestContext, RequestContextService,
    TransactionalConnection, isGraphQlErrorResult
} from '@vendure/core'
import type { Request, Response } from 'express'

import { ensure, gateway } from './gateway'
import { approved, methodCode } from './handler'
import { quote, samePrice } from './pricing'

export async function lockOrder(connection: TransactionalConnection, ctx: RequestContext, id: Order['id']) {
    const repository = connection.getRepository(ctx, Order)
    const sqljs = connection.rawConnection.options.type === 'sqljs'
    return repository.findOneOrFail({
        where: { id },
        lock: sqljs ? undefined : { mode: 'pessimistic_write' }
    })
}

@Controller('stapleport-collect')
export class CollectController {
    private readonly client = gateway()
    private readonly inflight = new Map<string, Promise<void>>()

    constructor(
        private readonly connection: TransactionalConnection,
        private readonly contexts: RequestContextService,
        private readonly orders: OrderService
    ) {}

    @Get('notify')
    @Header('Cache-Control', 'no-store')
    async notify(@Req() request: Request, @Res() response: Response) {
        try {
            const fields = this.client.verify(new URL(request.originalUrl, 'https://store.example').search)
            let job = this.inflight.get(fields.sign)
            if (!job) {
                job = this.settle(fields).finally(() => this.inflight.delete(fields.sign))
                this.inflight.set(fields.sign, job)
            }
            await job
            return response.status(200).type('text/plain').send('success')
        } catch {
            return response.status(400).type('text/plain').send('fail')
        }
    }

    private async settle(fields: Record<string, string>) {
        const [match, extra] = await this.connection.rawConnection.getRepository(Payment).find({
            where: { method: methodCode, transactionId: fields.trade_no },
            relations: { order: { channels: true } },
            take: 2
        })
        ensure(match && !extra)
        const channel = match.order.channels.find(c => String(c.id) === String(match.metadata.channelId))
        ensure(channel)
        const price = await quote(this.connection, this.client, match.order.code,
            match.order.currencyCode, match.amount, true)
        ensure(samePrice(price, match.metadata.price))
        const terms = this.client.terms(match.order.code, price.usdCents)
        ensure(Object.entries(terms).every(([k, v]) => fields[k] === v && match.metadata.terms?.[k] === v))
        ensure(match.metadata.origin === this.client.origin)
        const data = await this.client.query(terms, fields.trade_no)
        ensure(data.status === 1 && data.collect_status === 'paid')
        const ctx = await this.contexts.create({ apiType: 'admin', channelOrToken: channel })
        await this.connection.withTransaction(ctx, async tx => {
            const order = await lockOrder(this.connection, tx, match.order.id)
            const payments = await this.orders.getOrderPayments(tx, order.id)
            const payment = payments.find(p => p.id === match.id)
            ensure(payment && payment.method === methodCode &&
                payment.transactionId === fields.trade_no && payment.amount === match.amount && samePrice(price, payment.metadata.price) &&
                String(payment.metadata.channelId) === String(channel.id) && payment.metadata.origin === this.client.origin &&
                Object.entries(terms).every(([k, v]) => payment.metadata.terms?.[k] === v) &&
                order.code === match.order.code)
            if (payment.state === 'Settled') return
            ensure(order.active && order.state === 'ArrangingPayment' && order.currencyCode === price.currency &&
                order.totalWithTax === payment.amount && payment.state === 'CollectPending' &&
                payments.every(p => p.id === payment.id || ['Declined','Error','Cancelled'].includes(p.state)))
            approved.set(tx, fields.trade_no)
            try {
                const result = await this.orders.settlePayment(tx, payment.id)
                ensure(!isGraphQlErrorResult(result) && result.state === 'Settled')
                const updated = await this.connection.getRepository(tx, Order).findOneByOrFail({ id: order.id })
                ensure(updated.state === 'PaymentSettled')
            } finally {
                approved.delete(tx)
            }
        })
    }

    @Get('return')
    @Header('Cache-Control', 'no-store')
    @Header('Referrer-Policy', 'no-referrer')
    @Header('Content-Type', 'text/plain')
    receipt() {
        return 'Return to your store account to check payment status. Do not pay again.'
    }
}
