/* eslint-disable @typescript-eslint/no-non-null-assertion */
import { CurrencyCode, LanguageCode } from '@vendure/common/lib/generated-types';
import {
    ChannelService,
    Customer,
    EntityHydrator,
    mergeConfig,
    OrderService,
    Payment,
    RequestContext,
    TransactionalConnection,
} from '@vendure/core';
import {
    OrderStateTransitionError,
    PaymentFailedError,
} from '@vendure/core/dist/common/error/generated-graphql-shop-errors';
import {
    createErrorResultGuard,
    createTestEnvironment,
    E2E_DEFAULT_CHANNEL_TOKEN,
    ErrorResultGuard,
} from '@vendure/testing';
import nock from 'nock';
import fetch from 'node-fetch';
import path from 'path';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { initialData } from '../../../e2e-common/e2e-initial-data';
import { TEST_SETUP_TIMEOUT_MS, testConfig } from '../../../e2e-common/test-config';
import { StripePlugin } from '../src';
import { VendureStripeClient } from '../src/stripe-client';
import { StripeController } from '../src/stripe.controller';
import { stripePaymentMethodHandler } from '../src/stripe.handler';
import { StripeService } from '../src/stripe.service';

import {
    createProductDocument,
    createProductVariantsDocument,
    testCreateStockLocationDocument,
} from './graphql/admin-definitions';
import {
    createChannelDocument,
    createPaymentMethodDocument,
    getCustomerListDocument,
    getOrderPaymentsDocument,
} from './graphql/admin-definitions';
import { ResultOf } from './graphql/graphql-admin';
import { FragmentOf } from './graphql/graphql-shop';
import { createStripePaymentIntentDocument } from './graphql/shared-definitions';
import {
    addItemToOrderDocument,
    getActiveOrderDocument,
    testOrderFragment,
} from './graphql/shop-definitions';
import { setShipping } from './payment-helpers';

describe('Stripe payments', () => {
    const devConfig = mergeConfig(testConfig(), {
        plugins: [
            StripePlugin.init({
                storeCustomersInStripe: true,
            }),
        ],
    });
    const { shopClient, adminClient, server } = createTestEnvironment(devConfig);
    let started = false;
    let customers: ResultOf<typeof getCustomerListDocument>['customers']['items'];
    let order: FragmentOf<typeof testOrderFragment>;
    let serverPort: number;

    const orderGuard: ErrorResultGuard<FragmentOf<typeof testOrderFragment>> = createErrorResultGuard(
        input => !!input.lines,
    );

    async function postSucceededWebhook(
        currentOrder: Pick<FragmentOf<typeof testOrderFragment>, 'id' | 'code' | 'totalWithTax'>,
        paymentIntentId: string,
    ) {
        const payload = JSON.stringify({
            id: `evt_${paymentIntentId}`,
            object: 'event',
            api_version: '2022-11-15',
            type: 'payment_intent.succeeded',
            data: {
                object: {
                    id: paymentIntentId,
                    currency: 'usd',
                    status: 'succeeded',
                    amount_received: currentOrder.totalWithTax,
                    metadata: {
                        orderCode: currentOrder.code,
                        orderId: currentOrder.id.replace('T_', ''),
                        channelToken: E2E_DEFAULT_CHANNEL_TOKEN,
                    },
                },
            },
        });
        const signature = new Stripe('test-api-secret').webhooks.generateTestHeaderString({
            payload,
            secret: 'test-signing-secret',
        });
        return fetch(`http://localhost:${serverPort}/payments/stripe`, {
            method: 'post',
            body: payload,
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
        });
    }

    beforeAll(async () => {
        serverPort = devConfig.apiOptions.port;
        await server.init({
            initialData,
            productsCsvPath: path.join(__dirname, 'fixtures/e2e-products-minimal.csv'),
            customerCount: 2,
        });
        started = true;
        await adminClient.asSuperAdmin();
        ({
            customers: { items: customers },
        } = await adminClient.query(getCustomerListDocument, {
            options: {
                take: 2,
            },
        }));
    }, TEST_SETUP_TIMEOUT_MS);

    afterAll(async () => {
        await server.destroy();
    });

    it('Should start successfully', () => {
        expect(started).toEqual(true);
        expect(customers).toHaveLength(2);
    });

    it('Should prepare an order', async () => {
        await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
        const { addItemToOrder } = await shopClient.query(addItemToOrderDocument, {
            productVariantId: 'T_1',
            quantity: 2,
        });
        orderGuard.assertSuccess(addItemToOrder);
        order = addItemToOrder;
        expect(order.code).toBeDefined();
    });

    it('Should add a Stripe paymentMethod', async () => {
        const { createPaymentMethod } = await adminClient.query(createPaymentMethodDocument, {
            input: {
                code: `stripe-payment-${E2E_DEFAULT_CHANNEL_TOKEN}`,
                translations: [
                    {
                        name: 'Stripe payment test',
                        description: 'This is a Stripe test payment method',
                        languageCode: LanguageCode.en,
                    },
                ],
                enabled: true,
                handler: {
                    code: stripePaymentMethodHandler.code,
                    arguments: [
                        { name: 'apiKey', value: 'test-api-key' },
                        { name: 'webhookSecret', value: 'test-signing-secret' },
                    ],
                },
            },
        });
        expect(createPaymentMethod.code).toBe(`stripe-payment-${E2E_DEFAULT_CHANNEL_TOKEN}`);

        await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
        await setShipping(shopClient);
    });

    it('if no customer id exists, makes a call to create', async () => {
        let createCustomerPayload: { name: string; email: string } | undefined;
        const emptyList = { data: [] };
        nock('https://api.stripe.com/')
            .get(/\/v1\/customers.*/)
            .reply(200, emptyList);
        nock('https://api.stripe.com/')
            .post('/v1/customers', body => {
                createCustomerPayload = body;
                return true;
            })
            .reply(201, {
                id: 'new-customer-id',
            });
        nock('https://api.stripe.com/').post('/v1/payment_intents').reply(200, {
            client_secret: 'test-client-secret',
        });

        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(createCustomerPayload).toEqual({
            email: 'hayden.zieme12@hotmail.com',
            name: 'Hayden Zieme',
        });
    });

    it('should send correct payload to create payment intent', async () => {
        let createPaymentIntentPayload: any;
        const { activeOrder } = await shopClient.query(getActiveOrderDocument);
        nock('https://api.stripe.com/')
            .post('/v1/payment_intents', body => {
                createPaymentIntentPayload = body;
                return true;
            })
            .reply(200, {
                client_secret: 'test-client-secret',
            });
        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(createPaymentIntentPayload).toEqual({
            amount: activeOrder?.totalWithTax.toString(),
            currency: activeOrder?.currencyCode?.toLowerCase(),
            customer: 'new-customer-id',
            'automatic_payment_methods[enabled]': 'true',
            'metadata[channelToken]': E2E_DEFAULT_CHANNEL_TOKEN,
            'metadata[orderId]': '1',
            'metadata[orderCode]': activeOrder?.code,
            'metadata[languageCode]': 'en',
        });
        expect(createStripePaymentIntent).toEqual('test-client-secret');
    });

    // https://github.com/vendurehq/vendure/issues/1935
    it('should attach metadata to stripe payment intent', async () => {
        StripePlugin.options.metadata = async (injector, ctx, currentOrder) => {
            const hydrator = injector.get(EntityHydrator);
            await hydrator.hydrate(ctx, currentOrder, { relations: ['customer'] });
            return {
                customerEmail: currentOrder.customer?.emailAddress ?? 'demo',
            };
        };
        let createPaymentIntentPayload: any;
        const { activeOrder } = await shopClient.query(getActiveOrderDocument);
        nock('https://api.stripe.com/')
            .post('/v1/payment_intents', body => {
                createPaymentIntentPayload = body;
                return true;
            })
            .reply(200, {
                client_secret: 'test-client-secret',
            });
        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(createPaymentIntentPayload).toEqual({
            amount: activeOrder?.totalWithTax.toString(),
            currency: activeOrder?.currencyCode?.toLowerCase(),
            customer: 'new-customer-id',
            'automatic_payment_methods[enabled]': 'true',
            'metadata[channelToken]': E2E_DEFAULT_CHANNEL_TOKEN,
            'metadata[orderId]': '1',
            'metadata[orderCode]': activeOrder?.code,
            'metadata[languageCode]': 'en',
            'metadata[customerEmail]': customers[0].emailAddress,
        });
        expect(createStripePaymentIntent).toEqual('test-client-secret');
        StripePlugin.options.metadata = undefined;
    });

    // https://github.com/vendurehq/vendure/issues/2412
    it('should attach additional params to payment intent using paymentIntentCreateParams', async () => {
        StripePlugin.options.paymentIntentCreateParams = async (injector, ctx, currentOrder) => {
            const hydrator = injector.get(EntityHydrator);
            await hydrator.hydrate(ctx, currentOrder, { relations: ['customer'] });
            return {
                description: `Order #${currentOrder.code} for ${currentOrder.customer!.emailAddress}`,
            };
        };
        let createPaymentIntentPayload: any;
        const { activeOrder } = await shopClient.query(getActiveOrderDocument);
        nock('https://api.stripe.com/')
            .post('/v1/payment_intents', body => {
                createPaymentIntentPayload = body;
                return true;
            })
            .reply(200, {
                client_secret: 'test-client-secret',
            });
        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(createPaymentIntentPayload).toEqual({
            amount: activeOrder?.totalWithTax.toString(),
            currency: activeOrder?.currencyCode?.toLowerCase(),
            customer: 'new-customer-id',
            description: `Order #${activeOrder!.code} for ${activeOrder!.customer!.emailAddress}`,
            'automatic_payment_methods[enabled]': 'true',
            'metadata[channelToken]': E2E_DEFAULT_CHANNEL_TOKEN,
            'metadata[languageCode]': 'en',
            'metadata[orderId]': '1',
            'metadata[orderCode]': activeOrder?.code,
        });
        expect(createStripePaymentIntent).toEqual('test-client-secret');
        StripePlugin.options.paymentIntentCreateParams = undefined;
    });

    // https://github.com/vendurehq/vendure/issues/3183
    it('should attach additional options to payment intent using requestOptions', async () => {
        StripePlugin.options.requestOptions = (injector, ctx, currentOrder) => {
            return {
                stripeAccount: 'acct_connected',
            };
        };
        let connectedAccountHeader: any;
        let createPaymentIntentPayload: any;
        const { activeOrder } = await shopClient.query(getActiveOrderDocument);
        nock('https://api.stripe.com/', {
            reqheaders: {
                'Stripe-Account': headerValue => {
                    connectedAccountHeader = headerValue;
                    return true;
                },
            },
        })
            .post('/v1/payment_intents', body => {
                createPaymentIntentPayload = body;
                return true;
            })
            .reply(200, {
                client_secret: 'test-client-secret',
            });
        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(createPaymentIntentPayload).toEqual({
            amount: activeOrder?.totalWithTax.toString(),
            currency: activeOrder?.currencyCode?.toLowerCase(),
            customer: 'new-customer-id',
            'automatic_payment_methods[enabled]': 'true',
            'metadata[channelToken]': E2E_DEFAULT_CHANNEL_TOKEN,
            'metadata[orderId]': '1',
            'metadata[languageCode]': 'en',
            'metadata[orderCode]': activeOrder?.code,
        });
        expect(connectedAccountHeader).toEqual('acct_connected');
        expect(createStripePaymentIntent).toEqual('test-client-secret');
        StripePlugin.options.requestOptions = undefined;
    });

    // https://github.com/vendurehq/vendure/issues/2412
    it('should attach additional params to customer using customerCreateParams', async () => {
        StripePlugin.options.customerCreateParams = async (injector, ctx, currentOrder) => {
            const hydrator = injector.get(EntityHydrator);
            await hydrator.hydrate(ctx, currentOrder, { relations: ['customer'] });
            return {
                description: `Description for ${currentOrder.customer!.emailAddress}`,
                phone: '12345',
            };
        };

        await shopClient.asUserWithCredentials(customers[1].emailAddress, 'test');
        const { addItemToOrder } = await shopClient.query(addItemToOrderDocument, {
            productVariantId: 'T_1',
            quantity: 2,
        });
        orderGuard.assertSuccess(addItemToOrder);
        order = addItemToOrder;

        let createCustomerPayload: { name: string; email: string } | undefined;
        const emptyList = { data: [] };
        nock('https://api.stripe.com/')
            .get(/\/v1\/customers.*/)
            .reply(200, emptyList);
        nock('https://api.stripe.com/')
            .post('/v1/customers', body => {
                createCustomerPayload = body;
                return true;
            })
            .reply(201, {
                id: 'new-customer-id',
            });
        nock('https://api.stripe.com/').post('/v1/payment_intents').reply(200, {
            client_secret: 'test-client-secret',
        });

        const { activeOrder } = await shopClient.query(getActiveOrderDocument);

        await shopClient.query(createStripePaymentIntentDocument);
        expect(createCustomerPayload).toEqual({
            email: 'trevor_donnelly96@hotmail.com',
            name: 'Trevor Donnelly',
            description: `Description for ${activeOrder!.customer!.emailAddress}`,
            phone: '12345',
        });
    });

    // https://github.com/vendurehq/community-plugins/issues/25
    it('should pass requestOptions to customer list and create calls', async () => {
        StripePlugin.options.requestOptions = () => ({
            stripeAccount: 'acct_connected',
        });

        // Reset the cached Stripe customer id so the lookup/create path runs again.
        const connection = server.app.get(TransactionalConnection);
        const customerRepo = connection.rawConnection.getRepository(Customer);
        const dbCustomer = await customerRepo.findOneByOrFail({
            emailAddress: customers[1].emailAddress,
        });
        // `null` (not `undefined`) so TypeORM writes the column instead of skipping it.
        (dbCustomer.customFields as { stripeCustomerId: string | null }).stripeCustomerId = null;
        await customerRepo.save(dbCustomer, { reload: false });

        await shopClient.asUserWithCredentials(customers[1].emailAddress, 'test');

        // Both customer calls must carry the Stripe-Account header, otherwise the
        // customer is created on the platform account while the payment intent
        // targets the connected account ("No such customer" on intent creation).
        const stripeAccountHeaders: string[] = [];
        nock('https://api.stripe.com/', {
            reqheaders: {
                'Stripe-Account': headerValue => {
                    stripeAccountHeaders.push(headerValue);
                    return true;
                },
            },
        })
            .get(/\/v1\/customers.*/)
            .reply(200, { data: [] })
            .post('/v1/customers')
            .reply(201, { id: 'connected-account-customer-id' });
        nock('https://api.stripe.com/').post('/v1/payment_intents').reply(200, {
            client_secret: 'test-client-secret',
        });

        const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
        expect(stripeAccountHeaders).toEqual(['acct_connected', 'acct_connected']);
        expect(createStripePaymentIntent).toEqual('test-client-secret');
        StripePlugin.options.requestOptions = undefined;
        StripePlugin.options.customerCreateParams = undefined;
    });

    // https://github.com/vendurehq/vendure/issues/2450
    it('Should not crash on signature validation failure', async () => {
        const MOCKED_WEBHOOK_PAYLOAD = {
            id: 'evt_0',
            object: 'event',
            api_version: '2022-11-15',
            data: {
                object: {
                    id: 'pi_0',
                    currency: 'usd',
                    status: 'succeeded',
                },
            },
            livemode: false,
            pending_webhooks: 1,
            request: {
                id: 'req_0',
                idempotency_key: '00000000-0000-0000-0000-000000000000',
            },
            type: 'payment_intent.succeeded',
        };

        const payloadString = JSON.stringify(MOCKED_WEBHOOK_PAYLOAD, null, 2);

        const result = await fetch(`http://localhost:${serverPort}/payments/stripe`, {
            method: 'post',
            body: payloadString,
            headers: { 'Content-Type': 'application/json' },
        });

        // We didn't provided any signatures, it should result in a 400 - Bad request
        expect(result.status).toEqual(400);
    });

    // TODO: Contribution welcome: test webhook handling and order settlement
    // https://github.com/vendurehq/vendure/issues/2450
    it("Should validate the webhook's signature properly", async () => {
        await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');

        const { activeOrder } = await shopClient.query(getActiveOrderDocument);
        order = activeOrder!;

        const MOCKED_WEBHOOK_PAYLOAD = {
            id: 'evt_0',
            object: 'event',
            api_version: '2022-11-15',
            data: {
                object: {
                    id: 'pi_0',
                    currency: 'usd',
                    metadata: {
                        orderCode: order.code,
                        orderId: parseInt(order.id.replace('T_', ''), 10),
                        channelToken: E2E_DEFAULT_CHANNEL_TOKEN,
                    },
                    amount_received: order.totalWithTax,
                    status: 'succeeded',
                },
            },
            livemode: false,
            pending_webhooks: 1,
            request: {
                id: 'req_0',
                idempotency_key: '00000000-0000-0000-0000-000000000000',
            },
            type: 'payment_intent.succeeded',
        };

        const payloadString = JSON.stringify(MOCKED_WEBHOOK_PAYLOAD, null, 2);
        const stripeWebhooks = new Stripe('test-api-secret').webhooks;
        const header = stripeWebhooks.generateTestHeaderString({
            payload: payloadString,
            secret: 'test-signing-secret',
        });

        const event = stripeWebhooks.constructEvent(payloadString, header, 'test-signing-secret');
        expect(event.id).to.equal(MOCKED_WEBHOOK_PAYLOAD.id);
        await setShipping(shopClient);
        // Due to the `this.orderService.transitionToState(...)` fails with the internal lookup by id,
        // we need to put the order into `ArrangingPayment` state manually before calling the webhook handler.
        // const transitionResult = await adminClient.query(TRANSITION_TO_ARRANGING_PAYMENT, { id: order.id });
        // expect(transitionResult.transitionOrderToState.__typename).toBe('Order')

        const result = await fetch(`http://localhost:${serverPort}/payments/stripe`, {
            method: 'post',
            body: payloadString,
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
        });

        // I would expect to the status to be 200, but at the moment either the
        // `orderService.transitionToState()` or the `orderService.addPaymentToOrder()`
        // throws an error of 'error.entity-with-id-not-found'
        expect(result.status).toEqual(200);
    });

    it('Should not add a second Payment when the same event is redelivered', async () => {
        // Stripe retries on its own schedule after a slow or failed response, and an
        // endpoint can be replayed, so the settled event above can arrive again. This
        // replays it byte-for-byte: same PaymentIntent, same signature.
        const result = await postSucceededWebhook(order, 'pi_0');

        // A redelivery is not an error: Stripe must be told the event was handled,
        // otherwise it keeps retrying an event that is already settled.
        expect(result.status).toEqual(200);

        const { order: orderWithPayments } = await adminClient.query(getOrderPaymentsDocument, {
            id: order.id,
        });
        const paymentsForIntent = orderWithPayments!.payments!.filter(
            payment => payment.transactionId === 'pi_0',
        );
        expect(paymentsForIntent.length).toEqual(1);
    });

    it('Should acknowledge a settled replay without re-evaluating payment eligibility', async () => {
        // A replay of an event whose order has settled re-ran the checkout eligibility gate,
        // which can legitimately reject an order that has moved on since. That turned an
        // acknowledgement into a 5xx, and Stripe retried the event indefinitely.
        const stripeService = server.app.get(StripeService);
        const eligibilitySpy = vi
            .spyOn(stripeService, 'getStripeClient')
            .mockRejectedValue(new Error('Stripe payment method is not eligible for this order'));

        try {
            const result = await postSucceededWebhook(order, 'pi_0');
            // Nothing is left to settle, so the gate must not run at all.
            expect(eligibilitySpy).not.toHaveBeenCalled();
            expect(result.status).toEqual(200);
        } finally {
            eligibilitySpy.mockRestore();
        }

        const { order: orderWithPayments } = await adminClient.query(getOrderPaymentsDocument, {
            id: order.id,
        });
        const paymentsForIntent = orderWithPayments!.payments!.filter(
            payment => payment.transactionId === 'pi_0',
        );
        expect(paymentsForIntent.length).toEqual(1);
    });

    it('Should retry the transition in the default channel inside the same transaction', async () => {
        // The fallback used to build a brand-new request context, which carries no transaction
        // manager. The retried transition then ran on a second connection while this transaction
        // held the order row lock and waited for it, and Postgres closed that cycle with 55P03.
        await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
        const { addItemToOrder: fallbackOrder } = await shopClient.query(addItemToOrderDocument, {
            productVariantId: 'T_1',
            quantity: 1,
        });
        orderGuard.assertSuccess(fallbackOrder);
        await setShipping(shopClient);
        const { activeOrder: fallbackOrderWithShipping } =
            await shopClient.query(getActiveOrderDocument);
        orderGuard.assertSuccess(fallbackOrderWithShipping!);

        const orderService = server.app.get(OrderService);
        const transitionTarget = orderService as unknown as {
            transitionToState: (...args: unknown[]) => Promise<unknown>;
        };
        const originalTransition = transitionTarget.transitionToState.bind(orderService);
        const capturedContexts: RequestContext[] = [];
        const transitionSpy = vi
            .spyOn(transitionTarget, 'transitionToState')
            .mockImplementation(async (...args: unknown[]) => {
                capturedContexts.push(args[0] as RequestContext);
                if (capturedContexts.length === 1) {
                    // Force the cross-channel lookup failure the fallback exists for
                    // (vendurehq/vendure#3072).
                    return new OrderStateTransitionError({
                        fromState: 'AddingItems',
                        toState: 'ArrangingPayment',
                        transitionError: 'Simulated cross-channel lookup failure',
                    });
                }
                return originalTransition(...args);
            });

        try {
            const result = await postSucceededWebhook(
                fallbackOrderWithShipping,
                'pi_channel_fallback',
            );
            expect(result.status).toEqual(200);
        } finally {
            transitionSpy.mockRestore();
        }

        expect(capturedContexts.length).toBeGreaterThanOrEqual(2);
        // Vendure keeps the transaction manager on the context under Symbol('TRANSACTION_MANAGER'),
        // and that symbol is what makes a nested withTransaction reuse the same query runner
        // instead of opening a second connection.
        const transactionSymbol = Object.getOwnPropertySymbols(capturedContexts[0]).find(
            symbol => symbol.description === 'TRANSACTION_MANAGER',
        );
        expect(transactionSymbol).toBeDefined();
        expect(Object.getOwnPropertySymbols(capturedContexts[1])).toContain(transactionSymbol);
    });

    it('Should settle only once when the same event is delivered concurrently', async () => {
        // Overlapping deliveries of the same event: the second request must behave like
        // a sequential replay (200, no second payment) even when the first settlement is
        // still in flight.
        //
        // The overlap is forced deterministically: the first settlement is held at
        // addPaymentToOrder (past its idempotency check) while the second delivery runs.
        // customers[0]'s earlier order settled above, so this starts a new active order.
        await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
        const { addItemToOrder: concurrentOrder } = await shopClient.query(addItemToOrderDocument, {
            productVariantId: 'T_1',
            quantity: 1,
        });
        orderGuard.assertSuccess(concurrentOrder);
        await setShipping(shopClient);
        const { activeOrder: concurrentOrderWithShipping } = await shopClient.query(getActiveOrderDocument);

        const payload = JSON.stringify({
            id: 'evt_concurrent',
            object: 'event',
            api_version: '2022-11-15',
            type: 'payment_intent.succeeded',
            data: {
                object: {
                    id: 'pi_concurrent',
                    currency: 'usd',
                    status: 'succeeded',
                    amount_received: concurrentOrderWithShipping!.totalWithTax,
                    metadata: {
                        orderCode: concurrentOrder.code,
                        orderId: concurrentOrder.id.replace('T_', ''),
                        channelToken: E2E_DEFAULT_CHANNEL_TOKEN,
                    },
                },
            },
        });
        const stripeWebhooks = new Stripe('test-api-secret').webhooks;
        const postWebhook = () => {
            // Each delivery carries its own signature, as Stripe signs every delivery
            // attempt separately.
            const header = stripeWebhooks.generateTestHeaderString({
                payload,
                secret: 'test-signing-secret',
            });
            return fetch(`http://localhost:${serverPort}/payments/stripe`, {
                method: 'post',
                body: payload,
                headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
            });
        };

        // new Promise executor (not Promise.withResolvers): the repo still supports
        // Node 20, which lacks withResolvers.
        const deferred = () => {
            let resolve!: () => void;
            const promise = new Promise<void>(r => {
                resolve = r;
            });
            return { promise, resolve };
        };
        const firstReached = deferred();
        const firstGate = deferred();
        const secondGate = deferred();
        const secondQueued = deferred();
        const secondEntered = deferred();

        const orderService = server.app.get(OrderService);
        const originalAddPayment = orderService.addPaymentToOrder.bind(orderService);
        const addPaymentSpy = vi
            .spyOn(orderService, 'addPaymentToOrder')
            .mockImplementationOnce(async (...args) => {
                firstReached.resolve();
                await firstGate.promise;
                return originalAddPayment(...args);
            })
            .mockImplementationOnce(async (...args) => {
                await secondGate.promise;
                return originalAddPayment(...args);
            });

        // Waiting for the second delivery to *enter* the mutex is the only overlap signal that
        // does not depend on timing. A fixed sleep could elapse before the request even reached
        // the handler, and then the test would pass without ever exercising serialization.
        // The method is private in TypeScript and present at runtime.
        //
        // Entering is not enough on its own: a mutex that grants immediately also lets the second
        // delivery enter. The test therefore also records whether the second acquisition is still
        // *pending* while the first delivery is paused. With a no-op lock it resolves immediately.
        // The value is captured, not asserted here: raising before the gates are released would
        // leave both requests in flight and the concurrent order unsettled, which spills into the
        // retry tests below and times out teardown. Asserting after both deliveries finish keeps a
        // failure local to this test.
        const controller: { acquireOrderSettlementLock(orderCode: string): Promise<() => void> } =
            server.app.get(StripeController);
        const originalAcquire = controller.acquireOrderSettlementLock.bind(controller);
        let acquisitions = 0;
        let secondAcquired = false;
        const acquireSpy = vi
            .spyOn(controller, 'acquireOrderSettlementLock')
            .mockImplementation(async orderCode => {
                const attempt = ++acquisitions;
                if (attempt === 2) {
                    secondEntered.resolve();
                }
                const release = await originalAcquire(orderCode);
                if (attempt === 2) {
                    secondAcquired = true;
                    secondQueued.resolve();
                }
                return release;
            });

        try {
            const firstDelivery = postWebhook();
            // The first settlement is now in flight, past its idempotency check: hold
            // it there while the second delivery overlaps it.
            await firstReached.promise;
            const secondDelivery = postWebhook();
            // The second delivery is inside the mutex method. Let the event loop turn: a lock
            // that grants immediately would settle here, the real one cannot until the first
            // delivery releases it.
            await secondEntered.promise;
            await new Promise(resolve => setImmediate(resolve));
            const secondWaitedForTheMutex = secondAcquired === false;

            firstGate.resolve();
            const firstResult = await firstDelivery;
            // Once the first delivery settled, the mutex hands over to the second.
            await secondQueued.promise;
            secondGate.resolve();
            const secondResult = await secondDelivery;

            expect(secondWaitedForTheMutex).toBe(true);
            expect(firstResult.status).toEqual(200);
            expect(secondResult.status).toEqual(200);
            // The second delivery must never have reached the settlement work: with the mutex
            // it finds the payment recorded by the first one and returns.
            expect(acquisitions).toEqual(2);
            expect(addPaymentSpy).toHaveBeenCalledTimes(1);

            const { order: orderWithPayments } = await adminClient.query(getOrderPaymentsDocument, {
                id: concurrentOrder.id,
            });
            const paymentsForIntent = orderWithPayments!.payments!.filter(
                payment => payment.transactionId === 'pi_concurrent',
            );
            expect(paymentsForIntent.length).toEqual(1);
            expect(orderWithPayments!.state).toEqual('PaymentSettled');
        } finally {
            acquireSpy.mockRestore();
            addPaymentSpy.mockRestore();
        }
    });

    it.each(['lock acquisition', 'state transition', 'payment creation'])(
        'Should return 500 on failed %s and settle exactly once on redelivery',
        async failureStage => {
            await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
            const { addItemToOrder: retryOrder } = await shopClient.query(addItemToOrderDocument, {
                productVariantId: 'T_1',
                quantity: 1,
            });
            orderGuard.assertSuccess(retryOrder);
            await setShipping(shopClient);
            const { activeOrder } = await shopClient.query(getActiveOrderDocument);
            orderGuard.assertSuccess(activeOrder!);
            const paymentIntentId = `pi_retry_${failureStage.replaceAll(' ', '_')}`;
            const orderService = server.app.get(OrderService);
            const failureSpy =
                failureStage === 'lock acquisition'
                    ? vi
                          .spyOn(
                              StripeController.prototype as unknown as {
                                  lockOrderForUpdate: (...args: unknown[]) => Promise<void>;
                              },
                              'lockOrderForUpdate',
                          )
                          .mockRejectedValueOnce(new Error('Simulated database lock failure'))
                    : failureStage === 'state transition'
                      ? vi
                            .spyOn(orderService, 'transitionToState')
                            .mockResolvedValue(
                                new OrderStateTransitionError({
                                    fromState: 'AddingItems',
                                    toState: 'ArrangingPayment',
                                    transitionError: 'Simulated transition failure',
                                }),
                            )
                      : vi
                            .spyOn(orderService, 'addPaymentToOrder')
                            .mockResolvedValue(
                                new PaymentFailedError({
                                    paymentErrorMessage: 'Simulated settlement failure',
                                }),
                            );

            try {
                const failedDelivery = await postSucceededWebhook(activeOrder, paymentIntentId);
                expect(failedDelivery.status).toEqual(500);
                const { order: failedOrder } = await adminClient.query(getOrderPaymentsDocument, {
                    id: retryOrder.id,
                });
                expect(failedOrder!.state).toEqual(activeOrder.state);
                expect(failedOrder!.payments).toHaveLength(0);
            } finally {
                failureSpy.mockRestore();
            }

            expect((await postSucceededWebhook(activeOrder, paymentIntentId)).status).toEqual(200);
            expect((await postSucceededWebhook(activeOrder, paymentIntentId)).status).toEqual(200);
            const { order: settledOrder } = await adminClient.query(getOrderPaymentsDocument, {
                id: retryOrder.id,
            });
            expect(settledOrder!.state).toEqual('PaymentSettled');
            expect(
                settledOrder!.payments!.filter(payment => payment.transactionId === paymentIntentId),
            ).toHaveLength(1);
        },
    );

    // https://github.com/vendurehq/community-plugins/issues/45
    it('Should reject an invalid signature without looking up the order', async () => {
        const MOCKED_WEBHOOK_PAYLOAD = {
            id: 'evt_untrusted',
            object: 'event',
            api_version: '2022-11-15',
            data: {
                object: {
                    id: 'pi_untrusted',
                    currency: 'usd',
                    metadata: {
                        orderCode: 'DOESNOTEXIST',
                        orderId: 99999999,
                        channelToken: E2E_DEFAULT_CHANNEL_TOKEN,
                    },
                    amount_received: 10000,
                    status: 'succeeded',
                },
            },
            livemode: false,
            pending_webhooks: 1,
            request: {
                id: 'req_untrusted',
                idempotency_key: '00000000-0000-0000-0000-000000000000',
            },
            type: 'payment_intent.succeeded',
        };

        const payloadString = JSON.stringify(MOCKED_WEBHOOK_PAYLOAD, null, 2);
        const stripeWebhooks = new Stripe('test-api-secret').webhooks;
        // Signed with the wrong secret: verification must fail before the
        // (nonexistent) order is ever looked up.
        const header = stripeWebhooks.generateTestHeaderString({
            payload: payloadString,
            secret: 'wrong-signing-secret',
        });

        const result = await fetch(`http://localhost:${serverPort}/payments/stripe`, {
            method: 'post',
            body: payloadString,
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
        });

        expect(result.status).toEqual(400);
        expect(await result.text()).toContain('Error verifying Stripe webhook signature');
    });

    // https://github.com/vendurehq/vendure/issues/3249
    it('Should skip events without expected metadata, when the plugin option is set', async () => {
        StripePlugin.options.skipPaymentIntentsWithoutExpectedMetadata = true;

        const MOCKED_WEBHOOK_PAYLOAD = {
            id: 'evt_0',
            object: 'event',
            api_version: '2022-11-15',
            data: {
                object: {
                    id: 'pi_0',
                    currency: 'usd',
                    metadata: {
                        dummy: 'not a vendure payload',
                    },
                    amount_received: 10000,
                    status: 'succeeded',
                },
            },
            livemode: false,
            pending_webhooks: 1,
            request: {
                id: 'req_0',
                idempotency_key: '00000000-0000-0000-0000-000000000000',
            },
            type: 'payment_intent.succeeded',
        };

        const payloadString = JSON.stringify(MOCKED_WEBHOOK_PAYLOAD, null, 2);
        const stripeWebhooks = new Stripe('test-api-secret').webhooks;
        const header = stripeWebhooks.generateTestHeaderString({
            payload: payloadString,
            secret: 'test-signing-secret',
        });

        const result = await fetch(`http://localhost:${serverPort}/payments/stripe`, {
            method: 'post',
            body: payloadString,
            headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
        });

        expect(result.status).toEqual(200);
    });

    // https://github.com/vendurehq/community-plugins/issues/59
    describe('events whose object has no metadata', () => {
        // The object of a `balance.available` event is a Balance, which has no `metadata` field at all.
        const postBalanceEvent = async (objectOverrides: Record<string, unknown>) => {
            const MOCKED_WEBHOOK_PAYLOAD = {
                id: 'evt_balance',
                object: 'event',
                api_version: '2022-11-15',
                data: {
                    object: {
                        object: 'balance',
                        available: [{ amount: 0, currency: 'usd' }],
                        livemode: false,
                        pending: [{ amount: 0, currency: 'usd' }],
                        ...objectOverrides,
                    },
                },
                livemode: false,
                pending_webhooks: 1,
                request: {
                    id: null,
                    idempotency_key: null,
                },
                type: 'balance.available',
            };

            const payloadString = JSON.stringify(MOCKED_WEBHOOK_PAYLOAD, null, 2);
            const stripeWebhooks = new Stripe('test-api-secret').webhooks;
            const header = stripeWebhooks.generateTestHeaderString({
                payload: payloadString,
                secret: 'test-signing-secret',
            });

            return fetch(`http://localhost:${serverPort}/payments/stripe`, {
                method: 'post',
                body: payloadString,
                headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
            });
        };

        const withSkipOption = async (skip: boolean, run: () => Promise<void>) => {
            const previous = StripePlugin.options.skipPaymentIntentsWithoutExpectedMetadata;
            StripePlugin.options.skipPaymentIntentsWithoutExpectedMetadata = skip;
            try {
                await run();
            } finally {
                StripePlugin.options.skipPaymentIntentsWithoutExpectedMetadata = previous;
            }
        };

        it('Should skip events without a metadata field, when the plugin option is set', async () => {
            await withSkipOption(true, async () => {
                const result = await postBalanceEvent({});

                expect(result.status).toEqual(200);
                expect(await result.text()).toEqual('Event has no Vendure metadata, skipped.');
            });
        });

        it('Should skip events with null metadata, when the plugin option is set', async () => {
            await withSkipOption(true, async () => {
                const result = await postBalanceEvent({ metadata: null });

                expect(result.status).toEqual(200);
                expect(await result.text()).toEqual('Event has no Vendure metadata, skipped.');
            });
        });

        it('Should reject instead of skipping events without expected metadata, when the plugin option is not set', async () => {
            await withSkipOption(false, async () => {
                const incomplete = await postBalanceEvent({ metadata: { dummy: 'not a vendure payload' } });
                const missing = await postBalanceEvent({});
                const nullMetadata = await postBalanceEvent({ metadata: null });

                expect(incomplete.status).toEqual(500);
                expect(missing.status).toEqual(500);
                expect(nullMetadata.status).toEqual(500);

                const { statusCode, message } = (await incomplete.json()) as { statusCode: number; message: string };
                expect(await missing.json()).toMatchObject({ statusCode, message });
                expect(await nullMetadata.json()).toMatchObject({ statusCode, message });
            });
        });
    });

    // https://github.com/vendurehq/vendure/issues/1630
    describe('currencies with no fractional units', () => {
        let japanProductId: string;
        beforeAll(async () => {
            const JAPAN_CHANNEL_TOKEN = 'japan-channel-token';
            const { createChannel } = await adminClient.query(createChannelDocument, {
                input: {
                    code: 'japan-channel',
                    currencyCode: CurrencyCode.JPY,
                    token: JAPAN_CHANNEL_TOKEN,
                    defaultLanguageCode: LanguageCode.en,
                    defaultShippingZoneId: 'T_1',
                    defaultTaxZoneId: 'T_1',
                    pricesIncludeTax: true,
                },
            });

            adminClient.setChannelToken(JAPAN_CHANNEL_TOKEN);
            shopClient.setChannelToken(JAPAN_CHANNEL_TOKEN);

            const { createStockLocation } = await adminClient.query(testCreateStockLocationDocument, {
                input: {
                    name: 'Japan warehouse',
                },
            });

            const { createProduct } = await adminClient.query(createProductDocument, {
                input: {
                    translations: [
                        {
                            languageCode: LanguageCode.en,
                            name: 'Channel Product',
                            slug: 'channel-product',
                            description: 'Channel product',
                        },
                    ],
                },
            });
            const { createProductVariants } = await adminClient.query(createProductVariantsDocument, {
                input: [
                    {
                        productId: createProduct.id,
                        sku: 'PV1',
                        optionIds: [],
                        price: 5000,
                        stockLevels: [
                            {
                                stockLocationId: createStockLocation.id,
                                stockOnHand: 100,
                            },
                        ],
                        translations: [{ languageCode: LanguageCode.en, name: 'Variant 1' }],
                    },
                ],
            });
            japanProductId = createProductVariants[0]!.id;
            // Create a payment method for the Japan channel
            await adminClient.query(createPaymentMethodDocument, {
                input: {
                    code: `stripe-payment-${E2E_DEFAULT_CHANNEL_TOKEN}`,
                    translations: [
                        {
                            name: 'Stripe payment test',
                            description: 'This is a Stripe test payment method',
                            languageCode: LanguageCode.en,
                        },
                    ],
                    enabled: true,
                    handler: {
                        code: stripePaymentMethodHandler.code,
                        arguments: [
                            { name: 'apiKey', value: 'test-api-key' },
                            { name: 'webhookSecret', value: 'test-signing-secret' },
                        ],
                    },
                },
            });
        });

        it('prepares order', async () => {
            await shopClient.asUserWithCredentials(customers[0].emailAddress, 'test');
            const { addItemToOrder } = await shopClient.query(addItemToOrderDocument, {
                productVariantId: japanProductId,
                quantity: 1,
            });
            expect((addItemToOrder as any).totalWithTax).toBe(5000);
        });

        it('sends correct amount when creating payment intent', async () => {
            let createPaymentIntentPayload: any;
            const { activeOrder } = await shopClient.query(getActiveOrderDocument);
            nock('https://api.stripe.com/')
                .post('/v1/payment_intents', body => {
                    createPaymentIntentPayload = body;
                    return true;
                })
                .reply(200, {
                    client_secret: 'test-client-secret',
                });
            const { createStripePaymentIntent } = await shopClient.query(createStripePaymentIntentDocument);
            expect(createPaymentIntentPayload.amount).toBe((activeOrder!.totalWithTax / 100).toString());
            expect(createPaymentIntentPayload.currency).toBe('jpy');
        });
    });

    describe('VendureStripeClient configuration', () => {
        it('sets Stripe-Version header to the SDK pinned version by default', async () => {
            let capturedVersion: string | string[] | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/customers')
                .reply(function reply() {
                    capturedVersion = this.req.headers['stripe-version'];
                    return [200, { id: 'cus_test' }];
                });
            const client = new VendureStripeClient('sk_test_key', 'whsec_test');
            await client.customers.create({ email: 'test@example.com' });
            // The exact pinned version is owned by the SDK release; only the format is checked.
            expect(capturedVersion).toMatch(/^\d{4}-\d{2}-\d{2}(\.\w+)?$/);
        });

        it('sets Stripe-Version header to the explicit override when provided', async () => {
            let capturedVersion: string | string[] | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/customers')
                .reply(function reply() {
                    capturedVersion = this.req.headers['stripe-version'];
                    return [200, { id: 'cus_test' }];
                });
            const client = new VendureStripeClient('sk_test_key', 'whsec_test', '2024-06-20' as any);
            await client.customers.create({ email: 'test@example.com' });
            expect(capturedVersion).toBe('2024-06-20');
        });

        async function captureHttpLib(client: VendureStripeClient): Promise<string | undefined> {
            let userAgent: string | string[] | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/customers')
                .reply(function reply() {
                    userAgent = this.req.headers['x-stripe-client-user-agent'];
                    return [200, { id: 'cus_test' }];
                });
            await client.customers.create({ email: 'test@example.com' });
            return JSON.parse(String(userAgent)).httplib;
        }

        it('uses the SDK Node HTTP client by default', async () => {
            const client = new VendureStripeClient('sk_test_key', 'whsec_test');
            expect(await captureHttpLib(client)).toBe('node');
        });

        it('uses the httpClient option when provided', async () => {
            const client = new VendureStripeClient(
                'sk_test_key',
                'whsec_test',
                undefined,
                Stripe.createFetchHttpClient(),
            );
            expect(await captureHttpLib(client)).toBe('fetch');
        });
    });

    describe('createRefund', () => {
        const paymentIntentId = 'pi_for_refund_test';
        const refundAmount = 1234;

        async function callCreateRefund(reason?: string) {
            const stripeService: StripeService = server.app.get(StripeService);
            const orderService = server.app.get(OrderService);
            const channelService = server.app.get(ChannelService);
            const channel = await channelService.getDefaultChannel();
            const ctx = new RequestContext({
                apiType: 'admin',
                isAuthorized: true,
                authorizedAsOwnerOnly: false,
                channel,
                languageCode: LanguageCode.en,
            });
            const orders = await orderService.findAll(ctx, { take: 1 });
            const realOrder = orders.items[0];
            const syntheticPayment = { transactionId: paymentIntentId } as Payment;
            return stripeService.createRefund(ctx, realOrder, syntheticPayment, refundAmount, reason);
        }

        it('forwards a Stripe-enum reason as the structured `reason` field', async () => {
            let payload: Record<string, string> | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/refunds', body => {
                    payload = body;
                    return true;
                })
                .reply(200, { id: 're_test_enum', status: 'succeeded' });
            // Reset the Japan channel back to the default before calling.
            adminClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            shopClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            await callCreateRefund('requested_by_customer');
            expect(payload?.reason).toBe('requested_by_customer');
            expect(payload?.['metadata[vendureRefundReason]']).toBeUndefined();
        });

        it('stores a non-enum reason on metadata.vendureRefundReason', async () => {
            let payload: Record<string, string> | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/refunds', body => {
                    payload = body;
                    return true;
                })
                .reply(200, { id: 're_test_metadata', status: 'succeeded' });
            adminClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            shopClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            await callCreateRefund('customer-changed-mind');
            expect(payload?.reason).toBeUndefined();
            expect(payload?.['metadata[vendureRefundReason]']).toBe('customer-changed-mind');
        });

        it('forwards neither reason nor metadata when no reason is provided', async () => {
            let payload: Record<string, string> | undefined;
            nock('https://api.stripe.com/')
                .post('/v1/refunds', body => {
                    payload = body;
                    return true;
                })
                .reply(200, { id: 're_test_no_reason', status: 'succeeded' });
            adminClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            shopClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            await callCreateRefund(undefined);
            expect(payload?.reason).toBeUndefined();
            expect(payload?.['metadata[vendureRefundReason]']).toBeUndefined();
        });

        // Refunds are repeatable: two partial refunds of the same amount on the same PaymentIntent
        // are distinct refunds. A key derived from (payment intent, amount) would make Stripe replay
        // the first response for the second call, so no money would move for it while Vendure
        // records it as settled.
        it('does not reuse an idempotency key across two same-amount refunds on one payment intent', async () => {
            const capturedKeys: Array<string | string[] | undefined> = [];
            nock('https://api.stripe.com/')
                .post('/v1/refunds')
                .times(2)
                .reply(function reply() {
                    capturedKeys.push(this.req.headers['idempotency-key']);
                    return [200, { id: `re_idem_${capturedKeys.length}`, status: 'succeeded' }];
                });
            adminClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            shopClient.setChannelToken(E2E_DEFAULT_CHANNEL_TOKEN);
            const first = await callCreateRefund('requested_by_customer');
            const second = await callCreateRefund('requested_by_customer');
            expect(first.id).toBe('re_idem_1');
            expect(second.id).toBe('re_idem_2');
            expect(capturedKeys).toHaveLength(2);
            expect(capturedKeys[0]).not.toBe(capturedKeys[1]);
        });
    });
});
