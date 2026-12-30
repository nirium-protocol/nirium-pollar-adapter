# nirium-pollar-adapter

[![CI](https://github.com/nirium-protocol/nirium-pollar-adapter/actions/workflows/ci.yml/badge.svg)](https://github.com/nirium-protocol/nirium-pollar-adapter/actions/workflows/ci.yml)
[![Security Gate](https://github.com/nirium-protocol/nirium-pollar-adapter/actions/workflows/security-gate.yml/badge.svg)](https://github.com/nirium-protocol/nirium-pollar-adapter/actions/workflows/security-gate.yml)
[![npm](https://img.shields.io/npm/v/nirium-pollar-adapter)](https://www.npmjs.com/package/nirium-pollar-adapter)

Your user signs in with email or Google through [Pollar](https://pollar.xyz). This package lets that wallet pay for an API in USDC on Stellar, and lets your app keep a signed receipt of what the payment was for.

- **Pay.** `x402Fetch()` works like `fetch`. If the API answers `402`, the user's wallet signs and the request is sent again, paid.
- **Prove.** `anchorAuditRecord()` stores a receipt on IPFS, signed with your app's key. Anyone can check it at [nirium.xyz/verify](https://nirium.xyz/verify).

The user needs no XLM: the x402 facilitator pays the network fee. Your app never sees a key, and Nirium never holds the user's funds.

**Try it:** [nirium-pollar-x402-demo.vercel.app](https://nirium-pollar-x402-demo.vercel.app) (testnet). Sign in with Pollar, pay 0.05 test USDC, open the receipt.

## Install

```bash
npm install nirium-pollar-adapter @pollar/core
```

Node 22.12 or later. `@pollar/core` can be any version from 0.11.4 up to, but not including, 0.13.0. You only need it for `createPollarSigner()`.

## Quickstart

This runs on testnet, the default network. No real money moves.

```ts
import { PollarClient } from "@pollar/core";
import { createPollarSigner, createNiriumAdapter } from "nirium-pollar-adapter";

const pollar = new PollarClient({ apiKey: "pub_testnet_…" });
await pollar.login({ provider: "google" });

const nirium = createNiriumAdapter({ signer: createPollarSigner(pollar) });

// A normal fetch. The 402, the signature and the retry happen underneath.
const res = await nirium.x402Fetch("https://nirium-agent.fly.dev/api/v1/premium/market");
const data = await res.json();
```

That call costs the user 0.05 test USDC. In Pollar's dashboard, first allow the USDC contract and turn USDC on: see [Paying from a browser](#paying-from-a-browser).

For mainnet, use your `pub_mainnet_…` key, pass `network: "stellar:pubnet"` to both functions and call `https://nirium-agent-mainnet.fly.dev`. Each call then costs 0.05 real USDC.

**No Pollar account yet?** The signer is pluggable, so you can try the same path with a plain testnet key that holds test USDC:

```bash
git clone https://github.com/nirium-protocol/nirium-pollar-adapter.git
cd nirium-pollar-adapter && npm install && npm run build
NIRIUM_DEMO_SECRET=S… node examples/pay-with-keypair.mjs
```

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant U as User<br/>(email or Google login)
    participant W as Pollar wallet
    participant A as Your app<br/>+ nirium-pollar-adapter
    participant S as Paid API (x402)
    participant F as x402 facilitator
    participant N as Nirium Audit Trail
    U->>A: signs in with Pollar
    A->>S: request
    S-->>A: 402, price in USDC
    A->>W: signAuthEntry (the adapter translates)
    W-->>A: signed authorization, the key stays in the wallet
    A->>S: same request, with the payment
    S->>F: settle, the facilitator pays the fee
    S-->>A: 200 and the data
    A->>N: anchorAuditRecord({ record }), what the call was for
    N-->>A: receipt CID, anyone can check it
```

## What a receipt is for

A Stellar payment is already public. A receipt that only repeats who paid, who was paid and how much proves nothing new, so link the transaction instead.

A receipt is for what the ledger doesn't hold: which order or quote a payment was for, what the payer saw before paying, a payment your rules refused, a record outside the chain. It proves that the record didn't change after it was anchored, and which key signed it. It doesn't prove that what the record says is true. More in the [design FAQ](https://github.com/nirium-protocol/nirium/blob/main/docs/DESIGN-FAQ.md).

Put hashes in a receipt, not personal data. Nobody can guarantee that something is deleted from IPFS.

## API

### `createNiriumAdapter(config)`

| Option | Default | |
|---|---|---|
| `signer` | required | The user's signer. Use `createPollarSigner()` or any SEP-43 signer with `address` and `signAuthEntry` |
| `network` | `stellar:testnet` | Or `stellar:pubnet` |
| `attester` | none | Your app's own Stellar key, from `keypairAttester()`. It signs every receipt. Never the user's key |
| `pqAttester` | none | Your app's post-quantum key, from `mlDsa65Attester()`. It adds a second signature |
| `agentBaseUrl` | Nirium's API for the network | |
| `rpcUrl` | public RPC for the network | |
| `fetchImpl` | global `fetch` | For tests |

It returns:

- **`x402Fetch(url, init?)`**: pays on `402` and sends the request again. Any other answer comes back untouched.
- **`anchorAuditRecord({ hash?, record?, txHash?, tag? })`**: anchors a receipt and returns its CID. Free. Without `attester`, the receipt has no signature.
- **`getPremiumMarket()`**: a paid call to try, 0.05 USDC. Works on both networks.
- **`getCetesRate()`**: a reference rate for CETES, as a number. It is a fixed value that we update by hand, not a live price.
- **`getPremiumSignals()`**: closed since 1 Dec 2026. The API answers `410` without charging, so this throws. It is here only so that old code still compiles.

### `createPollarSigner(pollarClient, options?)`

| Option | Default | |
|---|---|---|
| `network` | `stellar:testnet` | |
| `address` | the signed-in wallet | |
| `rpcUrl` | public RPC for the network | |
| `validityLedgers` | `120`, about 10 minutes | Only used when you pass it a full authorization entry |

`canSignX402(pollar)` tells you if the client can sign, so you can disable a pay button until it can.

<details>
<summary>What it translates, and the error you get without it</summary>

`signAuthEntry` means two different things.

`stellar-sdk` hands the signer a **`HashIdPreimage`**, the thing about to be hashed, and expects the **raw signature** back. Pollar's `POST /tx/sign-auth-entry` expects the full **`SorobanAuthorizationEntry`** and returns the **signed entry**, because its backend checks what is being called against your app's signing rules, and a hash would tell it nothing.

Without the translation, Pollar answers `SOROBAN_AUTH_ENTRY_INVALID - "entryXdr is not a valid SorobanAuthorizationEntry"`. It reads like a broken XDR, but the XDR is fine and is only of the other type.

The preimage has the nonce, the expiry and the call. The adapter adds the signer's address and rebuilds the exact entry, so the hash that Pollar signs is byte for byte the one the SDK expects. The expiry comes from the preimage, never from the clock: it is inside the signed hash, so a different one would make the signature invalid.

</details>

### `anchorOnTransactionSuccess(pollarClient, adapter, options?)`

Anchors a receipt each time a Pollar transaction reaches `success`. It returns a function that stops it. Pollar doesn't report x402 payments here, so anchor those with `anchorAuditRecord()`.

```ts
import { Keypair } from "@stellar/stellar-sdk";
import { createNiriumAdapter, anchorOnTransactionSuccess, keypairAttester } from "nirium-pollar-adapter";

const adapter = createNiriumAdapter({
  signer,
  attester: keypairAttester(Keypair.fromSecret(process.env.APP_RECEIPT_KEY!), "my-app"),
});

const stop = anchorOnTransactionSuccess(pollar, adapter, {
  // What the payer saw before paying: the order, the amount. No personal data.
  context: (state) => orders.byTxHash(state.hash),
  onError: (err, hash) => console.error("anchor failed", hash, err),
});
```

A receipt key belongs on a server. If this runs in a browser, leave `attester` out, or sign on your server with `attestReceipt()`.

- **`context`** goes inside the record, so the hash and your signature cover it. If it returns nothing, nothing is anchored and `onError` gets a `MissingReceiptContextError`. Without `context`, the record only has `chain`, `network`, `hash` and `observedAt`: it says that your app saw the transaction, and little else.
- **`contextDigestOnly: true`** stores only the SHA-256 of `JSON.stringify(context)`. You keep the original and show it if there is a dispute.
- **Repeats:** the same hash is anchored once per process. After a restart it can be anchored again.
- **Errors** go to `onError`, never into Pollar's listener.
- **With `attester`,** the call throws if the API doesn't confirm that your key signed.
- **The transaction isn't checked** against the ledger here. That is a separate step for whoever verifies.

Other options: `chain` (default `"stellar"`) and `tag` (default `"pollar-tx"`).

### Post-quantum signature

Receipts are kept for years, and one day a large quantum computer could forge an ed25519 signature. With `pqAttester`, each receipt also carries an ML-DSA-65 signature (NIST FIPS 204).

```ts
attester: keypairAttester(appKey, "my-app"),
pqAttester: await mlDsa65Attester(seed), // 32 bytes. The seed never leaves your server
```

Register the key once, before your first receipt. Only the first one your account registers counts:

```bash
npx nirium-cli pq register --key-env APP_RECEIPT_KEY --pq-seed-env APP_PQ_SEED
npx nirium-cli verify <cid> --require-pq   # checks both signatures and the registration
```

This protects the receipt, not the payment.

### `activateWallet(publicKey, { secretKey })`

Only for apps whose Pollar funding mode is **Deferred** (Dashboard → Treasury → Funding Mode), where the account isn't created on the ledger at login. This creates it, with 0 XLM and its reserves sponsored by Pollar. **Server only:** it needs your `sec_…` key.

```ts
const result = await activateWallet(wallet.address, { secretKey: process.env.POLLAR_SECRET_KEY! });
// { activated: true, amount: "0" }   created now
// { activated: false }               it already existed, not an error
// { queued: true, … }                HTTP 202: the user approves it in their next session
```

Anything else throws a `PollarActivationError` with the `code` and `status` that Pollar sent.

## Paying from a browser

**In Pollar's dashboard:**

- **Wallets → Signing rules:** add the USDC contract with the function `transfer`, in lowercase. Until you do, Pollar refuses every signature.
- **Tokens:** turn on USDC, so that wallets get the trustline.

**On the API you call.** Nirium's already does this. If you run your own, these three headers are required, and without them the errors point somewhere else:

| Header | Without it |
|---|---|
| `Access-Control-Expose-Headers: PAYMENT-REQUIRED` | *"Failed to parse payment requirements"*, which reads like a bad signature |
| `Access-Control-Allow-Headers: PAYMENT-SIGNATURE` | The paid request never leaves the browser |
| `Access-Control-Allow-Headers: Access-Control-Expose-Headers` | The preflight fails, because `@x402/fetch` sends that header with the request |

**In your page's CSP,** `connect-src` needs the API, the Soroban RPC and `sdk.api.pollar.xyz`.

## Why it isn't a Pollar `AdapterFn`

Pollar's own adapters return `{ unsignedTransaction }`, and a hook signs it and submits it to the network. An x402 payment isn't submitted by the user: they sign an authorization, it goes to the seller in a header, and the facilitator settles it. So you use `createNiriumAdapter()` directly, not through `PollarProvider adapters`.

## What we have checked

All of these are our own tests, not customer use.

| Date | Network | What | Proof |
|---|---|---|---|
| 25 Dec 2026 | testnet | `examples/pay-with-keypair.mjs`: payment and signed receipt | [`0ba5694e…`](https://stellar.expert/explorer/testnet/tx/0ba5694ec04264a9ab24cc6e66c21bcb54b7fac88db985ea3a7fcd0bbe6dab7f), [receipt](https://nirium.xyz/verify?cid=QmY5CdyMhTUDUyXr8kZHcCkFL3qpaujVy5FnjNqxzyPhER) |
| 8 Dec 2026 | testnet | Receipt with the post-quantum signature | [receipt](https://nirium.xyz/verify?cid=Qmew6Mu21vXvCaG9Cn6xQ4NxeUoVL1Nez7R9GF1mJD4wge) |
| 29 Nov 2026 | testnet | Receipt with `context` | [receipt](https://nirium.xyz/verify?cid=QmYEodovqiwJeGtsN4cHnMwm5ouXzG2VSUFtvigHNfqMdU) |
| 15 Nov 2026 | testnet | Pollar's demo app, with [our fix](https://github.com/pollar-xyz/pollar-apps/pull/37), merged by Pollar | [`75c8b590…`](https://stellar.expert/explorer/testnet/tx/75c8b590d2ddef1b0d082df43f90cad9ac4d1014678e3d8b34df8dae284c8fb0), [receipt](https://nirium.xyz/verify?cid=QmcwsCMfd53mSFAXocRqTXdiJkAkU6DnRf9Dup7pR8Y6EZ) |
| 1 Nov 2026 | testnet | `anchorOnTransactionSuccess()` on a Pollar payment | [`95717202…`](https://stellar.expert/explorer/testnet/tx/95717202be514ed0ae6d59d88c5950d79ff94b40dad709a430691ad6c4449b7b), [receipt](https://nirium.xyz/verify?cid=QmboKKkuwck3zvRx2bqnzUdDFkrEtc1VUHo6rrzm9nyBtD) |
| 5 Aug 2026 | mainnet | Google login, 0.02 USDC paid with 0 XLM in the wallet | [`e4fa3df9…`](https://stellar.expert/explorer/public/tx/e4fa3df9cb225a4d7f64dd0082eb38218ada4b4af3378f288989a5d4b1116ed9) |
| 27 Jul 2026 | mainnet | Plain key, 0.02 USDC | [`25ebaf9a…`](https://stellar.expert/explorer/public/tx/25ebaf9aa7e72c1c3edcc43a1c18aaa102c12eee42c57e02fed4fda79af6605d), [receipt](https://nirium.xyz/verify?cid=QmZiwxidm7pcTqNufxzFyUc7qJrCRN2TKRNwcXkg7vUUwR) |

The two mainnet payments used the signals endpoint, which is closed now. The mainnet API still settles payments: the last one is from [9 Dec 2026](https://stellar.expert/explorer/public/tx/74215875d1daefa9686a226a9f7b7445e0092b377751e8604f9aab5aaa7eb918), our own test, not made with this package.

CI runs the type check and the tests against `@pollar/core` 0.11.4 and 0.12.0. No outside firm has audited this package: see [SECURITY.md](SECURITY.md).

Pollar's [x402 guide](https://docs.pollar.xyz/docs/guides/x402-payments) uses this package in its "Try it against Nirium" example. Pollar and Nirium are separate projects.

## More

- [`nirium`](https://github.com/nirium-protocol/nirium): the SDK, the CLI and the MCP server, for apps that don't use Pollar
- [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

Apache-2.0, see [LICENSE](LICENSE). You can use, change and share this code and its docs. When you share them, changed or not, keep the license and the credit in [NOTICE](NOTICE).
