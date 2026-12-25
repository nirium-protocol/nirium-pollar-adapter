import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  createNiriumAdapter,
  keypairAttester,
  mlDsa65Attester,
  attestPqReceipt,
} from "../dist/index.js";

const SEED = "ef".repeat(32);
const RECORD = { order: "A-12", amount: "0.05", asset: "USDC" };
const sha = (s) => createHash("sha256").update(s).digest("hex");
const signer = { address: "GABC", signAuthEntry: async () => ({ signedAuthEntry: "" }) };

// Like the real node: ML-DSA-65 over the same statement, then pqAttested.
function fakeNode({ confirmPq = true } = {}) {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const contentSha = body.hash ? body.hash : sha(JSON.stringify(body.record));
    const ok = body.pq && ml_dsa65.verify(Buffer.from(body.pq.signature, "base64"),
      Buffer.from(`nirium-audit-v1:${contentSha}`, "utf8"), Buffer.from(body.pq.key, "base64"));
    return new Response(JSON.stringify({
      cid: "QmPq", attestedBy: body.agent?.key, ...(ok && confirmPq ? { pqAttested: true } : {}),
    }), { status: 201, headers: { "content-type": "application/json" } });
  };
  return { bodies, fetchImpl };
}

test("mlDsa65Attester(seed) gives the same key as ml_dsa65.keygen(seed)", async () => {
  const a = await mlDsa65Attester(SEED);
  const expected = ml_dsa65.keygen(Buffer.from(SEED, "hex")).publicKey;
  assert.deepEqual(Buffer.from(a.publicKey), Buffer.from(expected));
  await assert.rejects(() => mlDsa65Attester("abc"), /64/);
});

test("with attester + pqAttester every anchor carries a pq block the node confirms", async () => {
  const kp = Keypair.random();
  const { bodies, fetchImpl } = fakeNode();
  const adapter = createNiriumAdapter({
    signer, agentBaseUrl: "http://agent.test", fetchImpl,
    attester: keypairAttester(kp, "my-app"), pqAttester: await mlDsa65Attester(SEED),
  });
  const out = await adapter.anchorAuditRecord({ record: RECORD });
  assert.equal(out.pqAttested, true);
  assert.equal(bodies[0].pq.alg, "ml-dsa-65");
  assert.equal(bodies[0].agent.key, kp.publicKey());
  assert.equal(JSON.stringify(bodies[0]).includes(SEED), false, "the seed is never sent");
});

test("pqAttester without attester throws before sending anything", async () => {
  const { bodies, fetchImpl } = fakeNode();
  const adapter = createNiriumAdapter({
    signer, agentBaseUrl: "http://agent.test", fetchImpl, pqAttester: await mlDsa65Attester(SEED),
  });
  await assert.rejects(() => adapter.anchorAuditRecord({ record: RECORD }), /needs `attester`/);
  assert.equal(bodies.length, 0);
});

test("if the node does not confirm pqAttested, anchorAuditRecord throws", async () => {
  const kp = Keypair.random();
  const { fetchImpl } = fakeNode({ confirmPq: false });
  const adapter = createNiriumAdapter({
    signer, agentBaseUrl: "http://agent.test", fetchImpl,
    attester: keypairAttester(kp), pqAttester: await mlDsa65Attester(SEED),
  });
  await assert.rejects(() => adapter.anchorAuditRecord({ record: RECORD }), /did not confirm the post-quantum signature/);
});

test("attestPqReceipt signs the hash form the same way the node checks it", async () => {
  const h = "AB".repeat(32);
  const pq = await attestPqReceipt({ hash: `sha-256:${h}` }, await mlDsa65Attester(SEED));
  assert.ok(ml_dsa65.verify(Buffer.from(pq.signature, "base64"),
    Buffer.from(`nirium-audit-v1:${h.toLowerCase()}`, "utf8"), Buffer.from(pq.key, "base64")));
});

test("without pqAttester nothing changes: no pq block", async () => {
  const kp = Keypair.random();
  const { bodies, fetchImpl } = fakeNode();
  const adapter = createNiriumAdapter({ signer, agentBaseUrl: "http://agent.test", fetchImpl, attester: keypairAttester(kp) });
  await adapter.anchorAuditRecord({ record: RECORD });
  assert.equal(bodies[0].pq, undefined);
});
