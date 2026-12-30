# Changelog

All notable changes to the `nirium-pollar-adapter` package are documented here.

## Unreleased

- The package now ships a `NOTICE` file with the credit to keep.

## 0.8.2 - 2026-12-25

- **Errors are in English.** They were in Spanish, along with the help your editor shows. If your code matches the text of an error, update it. Error classes, `code` and `status` are the same.
- `getPremiumSignals()` is marked as deprecated. Its endpoint closed on 1 Dec 2026.
- The README is shorter and starts on testnet. It said that `getCetesRate()` returns 5.57: it is a value we update by hand, 5.55 today.
- `examples/pay-with-keypair.mjs` signs its receipt, and `examples/spike-19/spike.mjs` pays the market endpoint, because the signals one is closed.
- No other change in behavior.

## 0.8.1 - 2026-12-16

README only, so npm shows the corrected text. `getPremiumSignals()` and the note under the mainnet proofs said the signals endpoint works on testnet and answers `501` on mainnet. The hosted signal feed closed on 1 Dec 2026: the endpoint answers `410` on both networks without charging (checked live 16 Dec 2026), so the call throws. The usage comment at the top of `src/index.ts` now pays `/premium/market`. No behavior change.

## 0.8.0 - 2026-12-08

`createNiriumAdapter()` takes `pqAttester` (from the new `mlDsa65Attester(seed)`): next to `attester`, every anchored record also carries an ML-DSA-65 signature over the same `nirium-audit-v1:<content_sha256>` statement, and `anchorAuditRecord()` throws if the node does not confirm `pqAttested`, or if `pq` comes without an ed25519 signature. `attestPqReceipt()` signs elsewhere, and `AuditAnchorInput` takes a ready-made `pq`. Register the key with `nirium pq register` (nirium-cli 4.2.0). Adds `@noble/post-quantum`, loaded only when `mlDsa65Attester()` runs. README: the options table lists `attester` and `pqAttester`, and `anchorAuditRecord()` no longer says "No signature". Live check on testnet: registration `4be5bd33…`, receipt `Qmew6Mu2…`, `verify --require-pq` passed.

## 0.7.1 - 2026-12-08

README only, so npm shows the corrected text. The scope table and the AdapterFn section described the Treasury vault as "mainnet, invite-only". Treasury and Payouts were tested only with the Nirium team's own funds and discontinued on 30 Nov 2026, and were never part of this package (#46). The demo fix in pollar-xyz/pollar-apps#37 is now described as merged (28 Nov 2026), not awaiting review. No code change.

## 0.7.0 - 2026-11-29

`anchorOnTransactionSuccess()` takes `context` (or `contextDigestOnly`) so the receipt carries what the payer saw before paying, inside the signed record; with `context` set and nothing returned, nothing is anchored (`MissingReceiptContextError`). `createNiriumAdapter()` takes an `attester` (`keypairAttester()`) that signs every anchored record with the app's own key and throws if the node does not confirm it (#45).

## 0.6.6 - 2026-11-22

README: said IPFS "cannot be deleted". Corrected: nobody can guarantee deletion from IPFS, because anyone with the CID may have kept a copy; the advice is unchanged (anchor hashes, not personal data). No code change.

## 0.6.5 - 2026-11-17

README: a short note on what a receipt adds over the ledger, and an honest note on what an `anchorOnTransactionSuccess()` receipt shows (the app observed the transaction) with how to bind it to your own record. No code change.

## 0.6.4 - 2026-11-17

Package description and keywords updated. No code change.
