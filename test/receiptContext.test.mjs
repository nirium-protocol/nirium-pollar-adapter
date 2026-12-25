import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import {
  anchorOnTransactionSuccess,
  createNiriumAdapter,
  attestReceipt,
  keypairAttester,
  receiptContentSha256,
  MissingReceiptContextError,
} from "../dist/index.js";

const HASH = "c".repeat(64);
const tick = () => new Promise((r) => setTimeout(r, 5));
// For work that leaves the microtask queue (crypto.subtle): a fixed wait is a race.
const until = async (done, ms = 2000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await tick();
};
const sha = (s) => createHash("sha256").update(s).digest("hex");

function fakePollar() {
  const listeners = new Set();
  return {
    onTransactionStateChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    emit(next) {
      for (const cb of listeners) cb(next);
    },
  };
}

function fakeAdapter() {
  const calls = [];
  return {
    network: "stellar:testnet",
    calls,
    anchorAuditRecord: async (input) => {
      calls.push(input);
      return { cid: "Qm" + calls.length };
    },
  };
}

const CTX = { orderId: "ord_123", quote: "10.00 USDC", approvedBy: "buyer-key-G..." };

test("context goes inside the anchored record, not next to it", async () => {
  const pollar = fakePollar();
  const adapter = fakeAdapter();
  anchorOnTransactionSuccess(pollar, adapter, { context: () => CTX, now: () => 0 });
  pollar.emit({ step: "success", hash: HASH });
  await tick();
  assert.equal(adapter.calls.length, 1);
  assert.deepEqual(adapter.calls[0].record.context, CTX);
  assert.equal(adapter.calls[0].record.hash, HASH);
});

test("missing context: nothing is anchored and onError gets MissingReceiptContextError", async () => {
  const pollar = fakePollar();
  const adapter = fakeAdapter();
  const errors = [];
  let ctx = null;
  anchorOnTransactionSuccess(pollar, adapter, {
    context: () => ctx,
    onError: (e, h) => errors.push([e, h]),
  });
  pollar.emit({ step: "success", hash: HASH });
  await tick();
  assert.equal(adapter.calls.length, 0);
  assert.equal(errors.length, 1);
  assert.ok(errors[0][0] instanceof MissingReceiptContextError);
  assert.equal(errors[0][1], HASH);
  // An empty object counts as missing too.
  ctx = {};
  pollar.emit({ step: "success", hash: HASH });
  await tick();
  assert.equal(adapter.calls.length, 0);
  // Once the app has the context, the same hash can still be anchored.
  ctx = CTX;
  pollar.emit({ step: "success", hash: HASH });
  await tick();
  assert.equal(adapter.calls.length, 1);
});

test("contextDigestOnly keeps the context private and binds its sha-256", async () => {
  const pollar = fakePollar();
  const adapter = fakeAdapter();
  anchorOnTransactionSuccess(pollar, adapter, { context: async () => CTX, contextDigestOnly: true });
  pollar.emit({ step: "success", hash: HASH });
  await until(() => adapter.calls.length > 0);
  assert.equal(adapter.calls.length, 1);
  const rec = adapter.calls[0].record;
  assert.equal(rec.context, undefined);
  assert.equal(rec.contextSha256, sha(JSON.stringify(CTX)));
});

test("receiptContentSha256 matches the node: normalized hash, or sha-256 of JSON.stringify(record)", async () => {
  assert.equal(await receiptContentSha256({ hash: "sha-256:" + "AB".repeat(32) }), "ab".repeat(32));
  const record = { a: 1, b: "x", context: CTX };
  assert.equal(await receiptContentSha256({ record }), sha(JSON.stringify(record)));
});

test("attestReceipt signs nirium-audit-v1:<content_sha256> with the app key", async () => {
  const kp = Keypair.random();
  const record = { hash: HASH, context: CTX };
  const att = await attestReceipt({ record }, keypairAttester(kp, "my-app"));
  assert.equal(att.key, kp.publicKey());
  assert.equal(att.id, "my-app");
  const msg = Buffer.from(`nirium-audit-v1:${sha(JSON.stringify(record))}`, "utf8");
  assert.ok(kp.verify(msg, Buffer.from(att.signature, "base64")));
});

function adapterWithFetch(kp, reply) {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify(reply(bodies.at(-1))), { status: 200 });
  };
  const adapter = createNiriumAdapter({
    signer: { address: kp.publicKey() },
    fetchImpl,
    attester: keypairAttester(kp),
  });
  return { adapter, bodies };
}

test("with an attester, every anchor is signed and the node must confirm the key", async () => {
  const kp = Keypair.random();
  const { adapter, bodies } = adapterWithFetch(kp, (b) => ({ cid: "QmX", attestedBy: b.agent.key }));
  const out = await adapter.anchorAuditRecord({ record: { hash: HASH, context: CTX } });
  assert.equal(out.cid, "QmX");
  assert.equal(bodies[0].agent.key, kp.publicKey());
  const msg = Buffer.from(`nirium-audit-v1:${sha(JSON.stringify(bodies[0].record))}`, "utf8");
  assert.ok(kp.verify(msg, Buffer.from(bodies[0].agent.signature, "base64")));
});

test("if the node does not confirm the signing key, anchorAuditRecord throws", async () => {
  const kp = Keypair.random();
  const { adapter } = adapterWithFetch(kp, () => ({ cid: "QmY" }));
  await assert.rejects(() => adapter.anchorAuditRecord({ record: { hash: HASH } }), /did not confirm the signature/);
});
