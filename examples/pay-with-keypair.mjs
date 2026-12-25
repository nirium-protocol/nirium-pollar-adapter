// Pays Nirium's x402 test endpoint and anchors a signed receipt, with a plain Stellar key.
// It shows the adapter working end to end without Pollar. With a Pollar wallet, only the
// signer changes:
//
//   -  const signer = createEd25519Signer(secret, network);
//   +  const signer = createPollarSigner(pollarClient, { network });
//
// Testnet, 0.05 test USDC:
//   NIRIUM_DEMO_SECRET=S... node examples/pay-with-keypair.mjs
//
// Mainnet, 0.05 real USDC per run. You have to ask for it:
//   NIRIUM_DEMO_SECRET=S... NIRIUM_NETWORK=stellar:pubnet node examples/pay-with-keypair.mjs

import { Keypair } from "@stellar/stellar-sdk";
import { createEd25519Signer } from "@x402/stellar";
import { createNiriumAdapter, keypairAttester } from "../dist/index.js";

const secret = process.env.NIRIUM_DEMO_SECRET;
if (!secret) {
  console.error("Set NIRIUM_DEMO_SECRET to a Stellar secret key (S...) that holds USDC.");
  process.exit(1);
}

const network = process.env.NIRIUM_NETWORK ?? "stellar:testnet";
const signer = createEd25519Signer(secret, network);
const nirium = createNiriumAdapter({
  signer,
  network,
  // In your app this is the app's own key, not the user's. Here one key does both.
  attester: keypairAttester(Keypair.fromSecret(secret), "pollar-adapter-example"),
});

console.log(`network: ${network}`);
console.log(`payer:   ${signer.address}`);

// 1) Pay. The 402, the signature and the retry happen underneath.
const market = await nirium.getPremiumMarket();
console.log("paid:   ", JSON.stringify(market).slice(0, 120));

// 2) Anchor what the ledger doesn't say: what the payment was for.
const receipt = await nirium.anchorAuditRecord({
  record: { purpose: "adapter example", resource: "premium/market", at: new Date().toISOString() },
  tag: "adapter-example",
});
console.log(`receipt: https://nirium.xyz/verify?cid=${receipt.cid}`);
