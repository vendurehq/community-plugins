import type { Injector, Order, Payment, RequestContext } from '@vendure/core';
import '@vendure/core/dist/entity/custom-entity-fields';
import type { Request } from 'express';

import {
    StripeCustomerCreateParams,
    StripeHttpClient,
    StripeLatestApiVersion,
    StripeMetadataParam,
    StripePaymentIntentCreateParams,
    StripeRefundCreateParams,
    StripeRequestOptions,
} from './stripe-types';

// Note: deep import is necessary here because CustomCustomerFields is also extended in the Braintree
// plugin. Reference: https://github.com/microsoft/TypeScript/issues/46617
declare module '@vendure/core/dist/entity/custom-entity-fields' {
    interface CustomCustomerFields {
        stripeCustomerId?: string;
    }
}

type AdditionalPaymentIntentCreateParams = Partial<
    Omit<StripePaymentIntentCreateParams, 'amount' | 'currency' | 'customer'>
>;

type AdditionalRequestOptions = Partial<Omit<StripeRequestOptions, 'idempotencyKey'>>;

type AdditionalCustomerCreateParams = Partial<Omit<StripeCustomerCreateParams, 'email'>>;

type AdditionalRefundCreateParams = Partial<
    Omit<StripeRefundCreateParams, 'payment_intent' | 'amount' | 'charge'>
>;

/**
 * @description
 * Configuration options for the Stripe payments plugin.
 *
 * @docsCategory StripePlugin
 */
export interface StripePluginOptions {
    /**
     * @description
     * If set to `true`, a [Customer](https://stripe.com/docs/api/customers) object will be created in Stripe - if
     * it doesn't already exist - for authenticated users, which prevents payment methods attached to other Customers
     * to be used with the same PaymentIntent. This is done by adding a custom field to the Customer entity to store
     * the Stripe customer ID, so switching this on will require a database migration / synchronization.
     *
     * @default false
     */
    storeCustomersInStripe?: boolean;

    /**
     * @description
     * If set to `true`, the `apiKey` and `webhookSecret` arguments of the Stripe PaymentMethod are
     * encrypted in the database and redacted in API responses for users without the `ReadSecret`
     * permission. Otherwise they are stored in plain text.
     *
     * Requires Vendure 3.8.0 or later and a configured encryption key. The server refuses to start
     * if either is missing:
     *
     * @example
     * ```ts
     * import { DefaultEncryptionStrategy } from '@vendure/core';
     *
     * export const config: VendureConfig = {
     *     systemOptions: {
     *         encryptionStrategy: new DefaultEncryptionStrategy({
     *             secret: process.env.VENDURE_ENCRYPTION_KEY,
     *         }),
     *     },
     *     plugins: [StripePlugin.init({ encryptSecrets: true })],
     * };
     * ```
     *
     * Enabling this does not change values which are already stored: each one stays in plain text
     * until a new value is saved for it. After disabling this, encrypted values are no longer
     * decrypted, so both credentials must be entered again; until then, Stripe requests fail with
     * an error saying the credential is stored encrypted.
     *
     * @default false
     * @since 2.0.0
     */
    encryptSecrets?: boolean;

    /**
     * @description
     * Controls how the PaymentIntent captures funds.
     *
     * `'automatic'` (the default) charges the card as soon as the customer confirms payment, which
     * is the plugin's historic behaviour.
     *
     * `'manual'` uses Stripe's separate authorization and capture flow. Confirming the payment only
     * places a hold on the funds (PaymentIntent status `requires_capture`). The plugin then adds an
     * `Authorized` payment to the order so Vendure can allocate stock, and captures the funds only
     * once that payment is committed and the order safely reaches `PaymentAuthorized`. The capture
     * happens outside the database transaction, and the `payment_intent.succeeded` webhook settles
     * any payment that is still `Authorized` after a successful capture. If the order cannot be
     * arranged (for example the item sold out during checkout) or the authorization does not cover
     * the order total, the authorization is voided instead of charged, so the customer is never
     * charged for an order that cannot be fulfilled.
     *
     * Manual capture requires the `payment_intent.amount_capturable_updated` and
     * `payment_intent.canceled` webhook events to be enabled, and only applies to payment methods that support authorize-then-capture (cards and
     * several others). See the plugin README for details.
     *
     * @default 'automatic'
     * @since 3.2.0
     */
    captureMethod?: 'automatic' | 'manual';

    /**
     * @description
     * Attach extra metadata to Stripe payment intent creation call.
     *
     * @example
     * ```ts
     * import { EntityHydrator, VendureConfig } from '\@vendure/core';
     * import { StripePlugin } from '\@vendure-community/stripe-plugin';
     *
     * export const config: VendureConfig = {
     *   // ...
     *   plugins: [
     *     StripePlugin.init({
     *       metadata: async (injector, ctx, order) => {
     *         const hydrator = injector.get(EntityHydrator);
     *         await hydrator.hydrate(ctx, order, { relations: ['customer'] });
     *         return {
     *           description: `Order #${order.code} for ${order.customer!.emailAddress}`
     *         },
     *       }
     *     }),
     *   ],
     * };
     * ```
     *
     * Note: If the `paymentIntentCreateParams` is also used and returns a `metadata` key, then the values
     * returned by both functions will be merged.
     *
     * @since 1.9.7
     */
    metadata?: (
        injector: Injector,
        ctx: RequestContext,
        order: Order,
    ) => StripeMetadataParam | Promise<StripeMetadataParam>;

    /**
     * @description
     * Provide additional parameters to the Stripe payment intent creation. By default,
     * the plugin will already pass the `amount`, `currency`, `customer` and `automatic_payment_methods: { enabled: true }` parameters.
     *
     * For example, if you want to provide a `description` for the payment intent, you can do so like this:
     *
     * @example
     * ```ts
     * import { VendureConfig } from '\@vendure/core';
     * import { StripePlugin } from '\@vendure-community/stripe-plugin';
     *
     * export const config: VendureConfig = {
     *   // ...
     *   plugins: [
     *     StripePlugin.init({
     *       paymentIntentCreateParams: (injector, ctx, order) => {
     *         return {
     *           description: `Order #${order.code} for ${order.customer?.emailAddress}`
     *         },
     *       }
     *     }),
     *   ],
     * };
     * ```
     *
     * Note: a `capture_method` returned here is ignored. The plugin's `captureMethod` option is
     * authoritative, since the payment handler and webhook flow depend on it, so the intent is
     * always created with the configured mode and a conflicting value is logged and dropped.
     *
     * @since 2.1.0
     *
     */
    paymentIntentCreateParams?: (
        injector: Injector,
        ctx: RequestContext,
        order: Order,
    ) => AdditionalPaymentIntentCreateParams | Promise<AdditionalPaymentIntentCreateParams>;

    /**
     * @description
     * Provide additional options to the Stripe payment intent creation. By default,
     * the plugin will already pass the `idempotencyKey` parameter.
     *
     * For example, if you want to provide a `stripeAccount` for the payment intent, you can do so like this:
     *
     * @example
     * ```ts
     * import { VendureConfig } from '\@vendure/core';
     * import { StripePlugin } from '\@vendure-community/stripe-plugin';
     *
     * export const config: VendureConfig = {
     *   // ...
     *   plugins: [
     *     StripePlugin.init({
     *       requestOptions: (injector, ctx, order) => {
     *         return {
     *           stripeAccount: ctx.channel.seller?.customFields.connectedAccountId
     *         },
     *       }
     *     }),
     *   ],
     * };
     * ```
     *
     * @since 3.1.0
     *
     */
    requestOptions?: (
        injector: Injector,
        ctx: RequestContext,
        order: Order,
    ) => AdditionalRequestOptions | Promise<AdditionalRequestOptions>;

    /**
     * @description
     * Provide additional parameters to the Stripe customer creation. By default,
     * the plugin will already pass the `email` and `name` parameters.
     *
     * For example, if you want to provide an address for the customer:
     *
     * @example
     * ```ts
     * import { EntityHydrator, VendureConfig } from '\@vendure/core';
     * import { StripePlugin } from '\@vendure-community/stripe-plugin';
     *
     * export const config: VendureConfig = {
     *   // ...
     *   plugins: [
     *     StripePlugin.init({
     *       storeCustomersInStripe: true,
     *       customerCreateParams: async (injector, ctx, order) => {
     *         const entityHydrator = injector.get(EntityHydrator);
     *         const customer = order.customer;
     *         await entityHydrator.hydrate(ctx, customer, { relations: ['addresses'] });
     *         const defaultBillingAddress = customer.addresses.find(a => a.defaultBillingAddress) ?? customer.addresses[0];
     *         return {
     *           address: {
     *               line1: defaultBillingAddress.streetLine1 || order.shippingAddress?.streetLine1,
     *               postal_code: defaultBillingAddress.postalCode || order.shippingAddress?.postalCode,
     *               city: defaultBillingAddress.city || order.shippingAddress?.city,
     *               state: defaultBillingAddress.province || order.shippingAddress?.province,
     *               country: defaultBillingAddress.country.code || order.shippingAddress?.countryCode,
     *           },
     *         },
     *       }
     *     }),
     *   ],
     * };
     * ```
     *
     * @since 2.1.0
     */
    customerCreateParams?: (
        injector: Injector,
        ctx: RequestContext,
        order: Order,
    ) => AdditionalCustomerCreateParams | Promise<AdditionalCustomerCreateParams>;

    /**
     * @description
     * Provide additional parameters to the Stripe refund creation. By default,
     * the plugin will already pass the `payment_intent` and `amount` parameters.
     * The `payment` and `amount` arguments are the payment being refunded and the
     * amount of this refund in minor units.
     *
     * For example, with [destination charges](https://docs.stripe.com/connect/destination-charges#issue-refunds)
     * a refund is taken from the platform balance unless the transfer is reversed, and the
     * application fee is only returned if you ask for it:
     *
     * @example
     * ```ts
     * import { VendureConfig } from '\@vendure/core';
     * import { StripePlugin } from '\@vendure-community/stripe-plugin';
     *
     * export const config: VendureConfig = {
     *   // ...
     *   plugins: [
     *     StripePlugin.init({
     *       refundCreateParams: (injector, ctx, order, payment, amount) => {
     *         return {
     *           reverse_transfer: true,
     *           refund_application_fee: false,
     *         };
     *       }
     *     }),
     *   ],
     * };
     * ```
     *
     * @since 2.1.0
     */
    refundCreateParams?: (
        injector: Injector,
        ctx: RequestContext,
        order: Order,
        payment: Payment,
        amount: number,
    ) => AdditionalRefundCreateParams | Promise<AdditionalRefundCreateParams>;

    /**
     * @description
     * If your Stripe account also generates payment intents which are independent of Vendure orders, you can set this
     * to `true` to skip processing those payment intents.
     */
    skipPaymentIntentsWithoutExpectedMetadata?: boolean;

    /**
     * @description
     * The Stripe API version to send with every request. Defaults to the version
     * pinned by the installed `stripe` package, matching the API its TypeScript
     * types describe. Each `stripe` minor release can pin a newer version within
     * the same API release (for example `2026-09-30.endive`); set this option to
     * keep the version fixed across `stripe` upgrades.
     *
     * Override with an older version string (cast to `StripeLatestApiVersion`)
     * if you can't yet upgrade your Stripe account to the SDK's pinned version
     * and need the API to reply in the older shape. Note that the SDK's types
     * will then diverge from the actual responses.
     *
     * @default undefined (SDK pinned version)
     * @since 2.0.0
     */
    apiVersion?: StripeLatestApiVersion;

    /**
     * @description
     * Override the HTTP client used to talk to Stripe. When unset, the SDK uses
     * its default Node client (`node:http`/`node:https`). Pass a
     * `NodeHttpClient` with a custom `http.Agent` to route requests through a
     * proxy or tune keep-alive, or `Stripe.createFetchHttpClient()` to use
     * `globalThis.fetch`.
     *
     * @example
     * ```ts
     * import Stripe from 'stripe';
     * import { HttpsProxyAgent } from 'https-proxy-agent';
     *
     * StripePlugin.init({
     *     httpClient: Stripe.createNodeHttpClient(
     *         new HttpsProxyAgent(process.env.HTTPS_PROXY!),
     *     ),
     * });
     * ```
     *
     * @default undefined (the SDK's Node client)
     * @since 2.0.0
     */
    httpClient?: StripeHttpClient;
}

export interface RequestWithRawBody extends Request {
    rawBody: Buffer;
}
