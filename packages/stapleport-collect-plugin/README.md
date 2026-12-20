# Stapleport Collect for Vendure

An unofficial community payment plugin for [Vendure](https://docs.vendure.io/current/framework/core-concepts/payment). Customers pay a hosted invoice in **USDT on BSC (chain 56)**. The merchant runs a separate Stapleport EPay V1 gateway. Vendure records the order in USD or EUR. This package provides the backend and the redirect URL. Connect your own storefront to it.

**Stop if a wallet, browser or security tool warns about the site, contract, token or address.** Investigate independently before continuing. Never bypass warnings, disclose a seed phrase or give this plugin a wallet key. Verify the asset, chain, destination, expiry and amount before sending funds.

## Install

Use Vendure with TypeORM 0.3 and PostgreSQL with the standard order and payment processes. Tested with the workspace Vendure 3.6 prerelease on Node.js 24. From the monorepo root run

```sh
bun install --frozen-lockfile
cd packages/stapleport-collect-plugin
npm run build
npm test
npm pack
```

From the Vendure project, install the resulting tarball.

```sh
npm install /path/to/vendure-community-stapleport-collect-plugin-0.1.0.tgz
```

Add the plugin to the shared Vendure configuration used by the API and worker.

```ts
import { StapleportCollectPlugin } from '@vendure-community/stapleport-collect-plugin'

export const plugins = [
    StapleportCollectPlugin,
]
```

Keep existing plugins in the array. Generate, review and apply a Vendure migration to add the `stapleport_collect_quote` table before accepting orders. The entity stores a unique order reference and its price snapshot. Back it up with the store. Use a PostgreSQL pool with spare connections and a finite checkout timeout. The plugin commits a quote independently of the checkout transaction so a failed response can be retried at the same price.

## Configure a test store

Run the self-hosted Stapleport EPay gateway with its Collect SDK separately. Use its own public treasury address and durable database. For EUR, the same gateway origin must also expose `GET /fx/eur`. The base 0.1.0 EPay package alone lacks that route. The [checkout add-on](https://github.com/ZWJKFLC/collect-checkout/tree/main/checkout) provides it. Set these server-side variables identically on the gateway and Vendure.

| Variable | Test setting |
| --- | --- |
| `EPAY_NETWORK` | `sp-testnet` |
| `EPAY_ORIGIN` | `https://payments.example.org` |
| `EPAY_PID` | Your merchant ID, 1–12 digits without a leading zero |
| `EPAY_KEY` | Generate 32 random bytes and encode them as hex. Use a secret manager. |
| `EPAY_NOTIFY_URL` | `https://store.example.org/stapleport-collect/notify` |
| `EPAY_RETURN_URL` | `https://store.example.org/stapleport-collect/return` |

Use canonical HTTPS endpoints on port 443. Omit the trailing slash from the gateway origin. The two store URLs must reach the plugin by GET without redirects. Route any reverse proxy prefixes accordingly. Configure trusted proxies correctly so Vendure receives the shopper IP. EPay receives this IP and an opaque order reference. Disable caching and redact paths, query strings, bodies and private checkout links from logs, analytics and error reports. Restrict access to the secrets and databases. Keep gateway credentials out of the Admin UI and storefront.

In the Vendure Dashboard, create and enable a payment method for the intended channel.

- Use **stapleport-collect** for both the method code and handler.
- Choose **stapleport-usd-eur** as the eligibility checker.
- Label the method **Test USDSP on SP testnet (78756) — no fulfillment** in testing. Use **USDT on BSC (56)** for live checkout.
- Restrict checkout to a single payment for the full tax-inclusive total. Prevent shoppers from starting a second method while a Collect invoice is open.

## Connect the storefront

Once the order is in `ArrangingPayment`, call the Shop API.

```graphql
mutation StartCollectCheckout {
  addPaymentToOrder(input: { method: "stapleport-collect", metadata: {} }) {
    ... on Order {
      code
      state
      payments { method state metadata }
    }
    ... on ErrorResult { errorCode message }
  }
}
```

Find the payment with method `stapleport-collect` and state `CollectPending`. Show the network, asset, original price and exact amount from `payment.metadata.public` before redirecting. Use `public.url` only on the configured HTTPS gateway origin under `/pay/`. Treat this URL as private. On refresh, retrieve the existing payment via `activeOrder` and reuse the link. If creation timed out, check for an existing payment before retrying the same order. Never reuse an order code for another purchase.

- USD uses 1 USDT per USD. A USD 12.05 order costs 12.05 USDT on BSC.
- EUR uses the gateway's USD per EUR quote, for example `{"currency":"EUR","usd":"1.1723","date":"2026-12-18"}`. EUR 12.05 costs 14.13 USDT after rounding up to the next cent. The calculation uses integer arithmetic. The initial GET times out after 4.5 seconds. Invalid, future or older-than-four-calendar-day UTC quotes block creation.
- `public.price` holds `currency`, `cents`, `usdCents`, `rate` and `date`. `public.amount` is the exact token amount as a decimal string. A committed quote binds the order code, original currency, original cents and converted cents. Retries and notifications reuse it. Changed totals require reconciliation and a new order.
- Account for stablecoin price risk, network fees and Collect settlement costs separately. Payment verification measures receipt at the invoice address. Treasury settlement happens separately.

## Settlement and operations

SP testnet uses native **test USDSP on chain 78756**. A test payment can reach `test_paid` with gateway status 0. Vendure leaves the payment pending. It cannot settle or trigger fulfillment through this plugin. Use a separate store, merchant identity, database and gateway for tests. Disable fulfillment integrations there.

For live payments, set `EPAY_NETWORK=bsc` in a dedicated deployment. EPay signs GET notifications using its legacy V1 MD5 protocol. The plugin validates the signature, rejects duplicate parameters and issues a signed server-side POST query over HTTPS. It checks both transaction IDs, merchant, origin, order, channel, exact price, currency, network and paid status. A locked transaction settles the payment once. The browser return route only displays a message. Never fulfill from that route, a wallet screenshot or a pending invoice.

Vendure's default stock strategy allocates stock on transition from `ArrangingPayment` to `PaymentAuthorized` or `PaymentSettled`. Here the order stays in `ArrangingPayment` until verified BSC payment transitions it to `PaymentSettled`. Pending invoices and SP tests reserve no stock. If inventory runs out before payment, review the paid invoice and resolve the order manually. Check custom stock and fulfillment strategies separately.

There are no automatic refunds, voids, expiry cleanup or partial payments. Reconcile expired, late, underpaid, overpaid, missing and failed notifications against gateway records before cancelling or replacing an order. A local cancellation cannot revoke an on-chain transfer. Monitor pending payments and failed notifications. Keep the gateway identity and configuration stable for outstanding invoices. Review your local obligations before enabling live payments.

## Verify locally

`npm test` boots a real Vendure test application on loopback port 17362 with SQL.js and a simulated gateway. To exercise an unpacked Stapleport EPay 0.1.0 gateway on loopback port 17363, set `COLLECT_EPAY_DIR` to its absolute directory. Keep its SDK dependencies installed. The tests simulate the Collect SDK, FX response and notification transport. They use no real assets.

```sh
COLLECT_EPAY_DIR=/path/to/Stapleport_EPay npm test
```

Before production, validate the migration, connection pool capacity, concurrent callbacks across instances, inventory shortages, public HTTPS routing and notification retries in your staging deployment.

Need help with setup or a test payment? Use `/ask` in [Collect support on Discord](https://discord.gg/R2mCNM9GgT). Keep keys, checkout links and customer details private.
