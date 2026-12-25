# Security Policy

## Report a vulnerability

Please don't open a public issue. Write to **niriumprotocol@gmail.com**.

Tell us what is wrong, how to reproduce it and what it could lead to. If you have a fix in mind, include it.

| Within | What you get |
|---|---|
| 24 hours | Confirmation that we got your report |
| 72 hours | A first assessment |
| 7 days | A detailed answer with a plan |
| 30 days | A fix, if it is critical (our target) |

While we work on it, please don't publish it, don't use it further than you need to show it, and don't touch other people's data. We credit you when it is fixed, if you want.

## Scope

Everything in this package:

| Part | What it does |
|---|---|
| `createNiriumAdapter()`, `x402Fetch()` | Reads the 402, signs through your signer, sends the request again |
| `createPollarSigner()` | Translates between the entry Pollar signs and the hash that `stellar-sdk` signs |
| `anchorAuditRecord()`, `anchorOnTransactionSuccess()` | Send a receipt to Nirium's API, signed with your app's key if you set one |
| `activateWallet()` | Creates a Pollar wallet's account. Server only: it uses your Pollar secret key |

For the hosted API, the website and the contracts, see the security policies of [`nirium-core`](https://github.com/nirium-protocol/nirium-core/blob/main/SECURITY.md) and [`nirium`](https://github.com/nirium-protocol/nirium/blob/main/SECURITY.md).

**Out of scope:** third-party services (the Stellar network, Pollar, facilitators, IPFS gateways), social engineering of the team, denial of service against testnet, and problems in dependencies that are already public.

## Audit status

**No outside firm has audited this package.** None is scheduled. Only our own team has reviewed it.

It works on mainnet: the user signs the payment with their own wallet, and an independent facilitator settles it, never with a key held by Nirium.

## Controls in this package

- **It never sees a user's key.** It signs through the signer you pass.
- **The expiry comes from what is being signed,** never from the clock, so nobody can stretch a signature. If Pollar signs with another expiry, the payment stops with an error.
- **Two keys that are yours do pass through it,** if you use them: the app key for receipts (`attester`, `pqAttester`) and your Pollar secret key (`activateWallet`). Keep both on a server. The receipt keys never leave the process. The Pollar key is sent only to Pollar.
- **The API has to confirm the signature.** If you sign a receipt and the API doesn't confirm that same key, the call throws.
- **Little data by default.** `anchorOnTransactionSuccess()` sends only `chain`, `network`, `hash` and `observedAt`, plus the `context` you choose to add. Never put personal data there.
- **CI** runs the type check and the tests against `@pollar/core` 0.11.4 and 0.12.0. It blocks a merge on any high or critical advisory in the dependencies, with no exceptions list, and on any secret found by gitleaks.

A receipt is tamper-evident: a changed record no longer matches its CID. Nothing prevents the change itself.

## Corrections to this page

- Until 12 Oct 2026 it showed a pass count from our own checklist as if it were a rating.
- Until 23 Oct 2026 it listed parts that aren't in this repository, and said that Nirium ran on testnet only.
- Until 15 Nov 2026 it called our own review "passed".
- Until 24 Dec 2026 it said that an outside audit of the contracts was planned. None is scheduled.

The [previous version](https://github.com/nirium-protocol/nirium-pollar-adapter/blob/1c3c6f8/SECURITY.md) keeps the full dated notes.

## Contact

niriumprotocol@gmail.com, or [@niriumprotocol](https://x.com/niriumprotocol) on X for anything that is not a vulnerability.

---

*In effect since 12 May 2026. Last updated 25 December 2026.*
