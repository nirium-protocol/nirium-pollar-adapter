// ───────────────────────────────────────────────────────────────────────────
// nirium-pollar-adapter
//
// Lets an app that uses Pollar for login pay for APIs over x402 and anchor signed
// receipts, without handling keys or knowing how x402 works.
//
//   import { PollarClient } from "@pollar/core";
//   import { createPollarSigner, createNiriumAdapter } from "nirium-pollar-adapter";
//
//   const pollar = new PollarClient({ apiKey });
//   const nirium = createNiriumAdapter({ signer: createPollarSigner(pollar) }); // testnet
//
//   // A normal fetch. The 402, the signature and the retry happen underneath.
//   const res  = await nirium.x402Fetch("https://nirium-agent.fly.dev/api/v1/premium/market");
//   const data = await res.json();
//
// Why it works this way: in x402 v2 the client doesn't send a transfer and show its
// hash. It signs a Soroban authorization entry (SEP-43), sends it in a header, and the
// facilitator verifies it, settles it and pays the network fee. So nothing here builds
// a transaction by hand: @x402/fetch does the work, as in the `nirium` SDK.
//
// Nothing in this package holds a key or funds.
// ───────────────────────────────────────────────────────────────────────────

import { x402Client as X402ClientClass, wrapFetchWithPayment } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { Address, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import type { SignAuthEntry, SignTransaction } from "@stellar/stellar-sdk/contract";

// ── Config ───────────────────────────────────────────────────────────────────

export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

/**
 * The SEP-43 signer that x402 uses. Only `signAuthEntry` is required; clients don't
 * need `signTransaction`. Works for G and C accounts.
 */
export interface ClientStellarSigner {
  address: string;
  signAuthEntry: SignAuthEntry;
  signTransaction?: SignTransaction;
}

const DEFAULTS = {
  network: "stellar:testnet" as StellarNetwork,
  testnetAgent: "https://nirium-agent.fly.dev",
  pubnetAgent: "https://nirium-agent-mainnet.fly.dev",
  testnetRpc: "https://soroban-testnet.stellar.org",
  // SDF runs no public mainnet RPC: soroban.stellar.org does not exist.
  pubnetRpc: "https://soroban-rpc.mainnet.stellar.gateway.fm",
};

const isPubnet = (n: StellarNetwork) => n === "stellar:pubnet";

// ── Signer backed by Pollar ──────────────────────────────────────────────────

/** What `PollarClient.signAuthEntry` returns (@pollar/core 0.11 and later). */
export type PollarSignAuthEntryOutcome =
  | { status: "signed"; signedAuthEntry: string }
  | { status: "error"; details?: string }
  | { signedAuthEntry: string; signerAddress?: string };

/**
 * The least we need from Pollar's client. Duck-typed on purpose: @pollar/core still
 * changes often and we don't want to be tied to one version.
 */
export interface PollarLikeClient {
  address?: string;
  walletAddress?: string;
  getAuthState?: () => any;
  /**
   * Not the SEP-43 signature: Pollar asks for `validUntilLedger` (instead of
   * networkPassphrase and address) and answers with an outcome that has a `status`.
   */
  signAuthEntry?: (
    entryXdr: string,
    options: { validUntilLedger: number },
  ) => Promise<PollarSignAuthEntryOutcome>;
  signTransaction?: SignTransaction;
  signTx?: (unsignedXdr: string) => Promise<unknown>;
}

export interface PollarSignerOptions {
  /** The payer's address, if the client doesn't expose it yet. */
  address?: string;
  /** Network used to read the latest ledger. Default: stellar:testnet. */
  network?: StellarNetwork;
  /** Soroban RPC used to read the latest ledger. Default: the network's public one. */
  rpcUrl?: string;
  /**
   * How many ledgers the signature stays valid. Default 120, about 10 minutes at 5 s
   * per ledger: room for a slow facilitator without leaving a signature alive for long.
   */
  validityLedgers?: number;
}

const MISSING_SIGN_AUTH_ENTRY =
  "Pollar's client doesn't expose signAuthEntry(). It is available from " +
  "@pollar/core 0.11: update that package. Until then you can pass your own " +
  "signer to createNiriumAdapter({ signer }).";

// ── Two meanings of "sign an auth entry" ─────────────────────────────────────
//
// Same name, two contracts that don't match, and neither is wrong:
//
//   stellar-sdk (`AssembledTransaction.signAuthEntries` → `authorizeEntry`)
//     sends the **HashIdPreimage**, the thing about to be hashed, and expects the
//     **raw signature** back in base64. It builds the final entry itself.
//
//   Pollar (`POST /tx/sign-auth-entry`)
//     expects the full **SorobanAuthorizationEntry** and returns the **signed entry**,
//     because its backend checks the invocation tree against the allowlist before
//     signing, and for that it has to see the entry, not a hash.
//
// Without translation its backend answers `SOROBAN_AUTH_ENTRY_INVALID: entryXdr is
// not a valid SorobanAuthorizationEntry`, which reads like a broken XDR when the XDR
// is fine and only of the other type.
//
// The preimage has the nonce, the expiry and the invocation. The only thing the entry
// lacks is the signer's address, which we have. So the rebuilt entry is exact: the hash
// Pollar signs is the one the SDK expects.

/** Is this base64 a HashIdPreimage of a Soroban authorization? */
function asSorobanAuthPreimage(b64: string): xdr.HashIdPreimageSorobanAuthorization | null {
  try {
    const p = xdr.HashIdPreimage.fromXDR(b64, "base64");
    return p.switch().name === "envelopeTypeSorobanAuthorization"
      ? p.sorobanAuthorization()
      : null;
  } catch {
    return null;
  }
}

/** Rebuilds the unsigned entry that the preimage describes. */
function entryFromPreimage(
  pre: xdr.HashIdPreimageSorobanAuthorization,
  signerAddress: string,
): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(signerAddress).toScAddress(),
        nonce: pre.nonce(),
        signatureExpirationLedger: pre.signatureExpirationLedger(),
        // Unsigned: this is what Pollar fills in.
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: pre.invocation(),
  });
}

/**
 * Takes the 64 bytes of the ed25519 signature out of the entry Pollar returned.
 * `signature` is an ScVal and its shape depends on the account: for a classic account it
 * is a vec with one `{ public_key, signature }` map. The bare map and the bare bytes are
 * accepted too, so a change in the wrapping doesn't break this.
 */
function extractEd25519Signature(v: xdr.ScVal): Buffer {
  let node = v;
  if (node.switch().name === "scvVec") {
    const items = node.vec() ?? [];
    if (items.length !== 1) {
      throw new Error(
        `Pollar returned ${items.length} signatures in the auth entry; expected 1.`,
      );
    }
    node = items[0];
  }
  if (node.switch().name === "scvMap") {
    for (const e of node.map() ?? []) {
      const key = e.key();
      if (key.switch().name === "scvSymbol" && key.sym().toString() === "signature") {
        return e.val().bytes();
      }
    }
    throw new Error("The auth entry signed by Pollar has no `signature` field.");
  }
  if (node.switch().name === "scvBytes") return node.bytes();
  throw new Error(
    `Unexpected shape in the signature of Pollar's auth entry: ${node.switch().name}.`,
  );
}

/**
 * Wraps a Pollar client as a SEP-43 signer for x402.
 *
 * x402 asks for SEP-43 (`signAuthEntry(xdr, { networkPassphrase, address }) →
 * { signedAuthEntry }`) and Pollar for `signAuthEntry(xdr, { validUntilLedger }) →
 * { status, … }`. This translates between the two.
 */
export function createPollarSigner(
  pollar: PollarLikeClient,
  opts: PollarSignerOptions = {},
): ClientStellarSigner {
  const network = opts.network ?? DEFAULTS.network;
  const rpcUrl =
    opts.rpcUrl ?? (isPubnet(network) ? DEFAULTS.pubnetRpc : DEFAULTS.testnetRpc);
  const validityLedgers = opts.validityLedgers ?? 120;
  let rpcServer: rpc.Server | null = null;

  const resolveAddress = (): string => {
    const authState = pollar.getAuthState?.();
    const address =
      opts.address ??
      pollar.address ??
      pollar.walletAddress ??
      // @pollar/core 0.11 and later: the wallet is in the authenticated session.
      authState?.session?.wallet?.address ??
      authState?.walletAddress ??
      authState?.address;
    if (!address) {
      throw new Error(
        "No wallet is connected in Pollar. Call login() before paying, or pass " +
          "{ address } to createPollarSigner().",
      );
    }
    return address;
  };

  const signAuthEntry: SignAuthEntry = async (payload) => {
    if (typeof pollar.signAuthEntry !== "function") {
      throw new Error(MISSING_SIGN_AUTH_ENTRY);
    }
    const signerAddress = resolveAddress();

    // The Stellar SDK sends a preimage; a direct caller may send the entry. Decoding
    // tells them apart, with no guessing.
    const preimage = asSorobanAuthPreimage(payload);

    let entryXdr: string;
    let validUntilLedger: number;
    if (preimage) {
      entryXdr = entryFromPreimage(preimage, signerAddress).toXDR("base64");
      // The SDK set the expiry and it is INSIDE the hash that gets signed: asking
      // Pollar for a different one would give a signature that doesn't validate.
      validUntilLedger = preimage.signatureExpirationLedger();
    } else {
      entryXdr = payload;
      rpcServer ??= new rpc.Server(rpcUrl);
      const { sequence } = await rpcServer.getLatestLedger();
      validUntilLedger = sequence + validityLedgers;
    }

    const outcome = await pollar.signAuthEntry(entryXdr, { validUntilLedger });

    if ("status" in outcome && outcome.status === "error") {
      throw new Error(
        `Pollar refused to sign the auth entry: ${outcome.details ?? "no details"}`,
      );
    }
    const signedAuthEntry = (outcome as { signedAuthEntry?: string }).signedAuthEntry;
    if (!signedAuthEntry) {
      throw new Error("Pollar did not return signedAuthEntry.");
    }

    // Direct call (we were given an entry): return it as is.
    if (!preimage) return { signedAuthEntry, signerAddress };

    // Call from the SDK: it needs the raw signature, not the entry.
    const signed = xdr.SorobanAuthorizationEntry.fromXDR(signedAuthEntry, "base64");
    const creds = signed.credentials().address();
    const usedLedger = creds.signatureExpirationLedger();
    if (usedLedger !== validUntilLedger) {
      // If their backend shortened the window, it signed another hash and the signature
      // is useless. A clear error here beats a `txBadAuth` ten steps later.
      throw new Error(
        `Pollar signed with expiry ${usedLedger} instead of ${validUntilLedger}, `
        + "so the signature would not match the payment. Raise the limit in Auth Policy → Signature validity.",
      );
    }
    return {
      signedAuthEntry: extractEd25519Signature(creds.signature()).toString("base64"),
      signerAddress,
    };
  };

  const signer: ClientStellarSigner = {
    get address() {
      return resolveAddress();
    },
    signAuthEntry,
  };

  // signTransaction is optional for x402 clients; passed on only if it exists.
  if (typeof pollar.signTransaction === "function") {
    signer.signTransaction = pollar.signTransaction.bind(pollar);
  }

  return signer;
}

/** Can this client pay yet? Use it to disable the pay button. */
export function canSignX402(pollar: PollarLikeClient): boolean {
  return typeof pollar.signAuthEntry === "function";
}

// ── Deferred funding (Pollar's "Deferred mode") ──────────────────────────────
//
// In Deferred mode Pollar doesn't create the account on the ledger at login. Your
// backend does it with `POST /v3/wallets/fund`, which creates the account with its
// reserves sponsored by Pollar (checked on testnet, 31 Oct 2026: startingBalance "0").
// Never from the browser: the endpoint needs the SECRET key.
//
// Paying with x402 needs no XLM: the facilitator pays the network fee, and Pollar can
// sponsor the trustline too. A wallet with 0 XLM made a real x402 payment on mainnet
// (see the README).
//
// The two Pollar docs pages about this endpoint disagree on some codes (402 or 403, 503
// or 502 for the same case). So only 200 (done), 202 (queued) and 409 (already active,
// "safe to ignore") are read here. For anything else you get the `code` Pollar sent.

export interface ActivateWalletOptions {
  /** Pollar's secret key (sec_testnet_… or sec_mainnet_…). Server only, never in a browser. */
  secretKey: string;
  /** Base URL of Pollar's server. Default: https://server.api.pollar.xyz. */
  baseUrl?: string;
  /** The fetch to use (for tests or runtimes without a global one). */
  fetchImpl?: typeof fetch;
}

export interface ActivateWalletResult {
  /** `true` if this call created the account; `false` if it already existed (HTTP 409) or was queued. */
  activated: boolean;
  /** The starting balance Pollar reports. Only when `activated` is `true`. */
  amount?: string;
  /** `true` if Pollar queued it (HTTP 202, co-signed or self-custody wallet): the user approves it in their next session. */
  queued?: boolean;
}

/** Pollar refused the activation with a code other than "already active". */
export class PollarActivationError extends Error {
  constructor(
    message: string,
    /** The `code` Pollar sent (for example "WALLET_NOT_FOUND" or "FORBIDDEN"), or "UNKNOWN". */
    public readonly code: string,
    /** The HTTP status of the answer. */
    public readonly status: number,
  ) {
    super(message);
    this.name = "PollarActivationError";
  }
}

/**
 * Creates the on-chain account of a Pollar wallet in Deferred mode
 * (`POST /v3/wallets/fund`). Call it ONLY from your server: the secret key must never
 * reach a browser. Safe to call twice.
 *
 * A good moment is right after login, before you show the pay button. If your app
 * already gets paid from wallets with 0 XLM, you may never need it.
 */
export async function activateWallet(
  publicKey: string,
  options: ActivateWalletOptions,
): Promise<ActivateWalletResult> {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error(`activateWallet: "${publicKey}" is not a valid Stellar G... address.`);
  }
  const baseUrl = (options.baseUrl ?? "https://server.api.pollar.xyz").replace(/\/+$/, "");
  const doFetch = options.fetchImpl ?? fetch;

  const res = await doFetch(`${baseUrl}/v3/wallets/fund`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-pollar-api-key": options.secretKey,
    },
    body: JSON.stringify({ publicKey }),
  });

  let body: any = {};
  try {
    body = await res.json();
  } catch {
    // Empty or non-JSON body: handled below from the status alone.
  }

  if (res.status === 200 && body?.success !== false) {
    // Pollar v3 returns content.startingBalance (checked on testnet, 31 Oct 2026); v1 called it `amount`.
    return { activated: true, amount: body?.content?.startingBalance ?? body?.content?.amount };
  }
  if (res.status === 202) {
    return { activated: false, queued: true };
  }
  if (res.status === 409) {
    return { activated: false };
  }
  throw new PollarActivationError(
    `Pollar refused to activate ${publicKey}: HTTP ${res.status} ${body?.code ?? "(no code)"}`,
    body?.code ?? "UNKNOWN",
    res.status,
  );
}

// ── Adapter ──────────────────────────────────────────────────────────────────

export interface NiriumAdapterConfig {
  /** SEP-43 signer, usually createPollarSigner(pollarClient). */
  signer: ClientStellarSigner;
  /** CAIP-2. Default: stellar:testnet. */
  network?: StellarNetwork;
  /** Base URL of the API. Default: Nirium's for the network. */
  agentBaseUrl?: string;
  /** Soroban RPC. Default: the network's public one. */
  rpcUrl?: string;
  /** The fetch to use (for tests or runtimes without a global one). */
  fetchImpl?: typeof fetch;
  /**
   * Your app's key, which signs each receipt (see keypairAttester). Optional. Runs
   * wherever that key lives: normally your server, not the browser.
   */
  attester?: ReceiptAttester;
  /**
   * Your app's post-quantum key (ML-DSA-65), see mlDsa65Attester. Optional, and only
   * together with `attester`: it signs the same statement. It counts only if the
   * `attester` account registered this key before the receipt (`nirium pq register`,
   * nirium-cli 4.2.0 or later).
   */
  pqAttester?: PqReceiptAttester;
}

export interface AuditAnchorInput {
  /** SHA-256 in hex (64 characters), with or without the "sha-256:" prefix. */
  hash?: string;
  /** Small JSON (up to 8 KB). No personal data: nobody can guarantee deletion from IPFS. */
  record?: Record<string, unknown>;
  /**
   * Metadata, OUTSIDE the signature. Anything you need to prove (the payment, the order,
   * the quote) goes inside `record`, not here.
   */
  txHash?: string;
  tag?: string;
  /** The key that declares the record. Left out, `attester` signs for you if you set it. */
  agent?: AgentAttestation;
  /** A post-quantum signature you already made (attestPqReceipt). Left out, `pqAttester` signs if you set it. */
  pq?: PqAttestation;
}

/** Second signature, ML-DSA-65 (NIST FIPS 204), over the same `nirium-audit-v1:<content_sha256>`. */
export interface PqAttestation {
  alg: "ml-dsa-65";
  /** ML-DSA-65 public key in base64 (1,952 bytes). */
  key: string;
  /** Signature in base64 (3,309 bytes). */
  signature: string;
}

/** The APP's post-quantum key. Never the user's. */
export interface PqReceiptAttester {
  /** Raw ML-DSA-65 public key. */
  publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

/**
 * ML-DSA-65 key from a 32-byte seed (Uint8Array or 64 hex characters), the one that
 * `nirium pq keygen` saves. The seed never leaves this process.
 */
export async function mlDsa65Attester(seed: Uint8Array | string): Promise<PqReceiptAttester> {
  const bytes = typeof seed === "string" ? hexToBytes(seed) : seed;
  if (bytes.length !== 32) throw new Error("mlDsa65Attester: the seed must be 32 bytes (64 hex characters).");
  const { ml_dsa65 } = await import("@noble/post-quantum/ml-dsa.js");
  const { publicKey, secretKey } = ml_dsa65.keygen(bytes);
  return { publicKey, sign: (m: Uint8Array) => ml_dsa65.sign(m, secretKey) };
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("mlDsa65Attester: the seed must be 64 hex characters.");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The ed25519 signature over `nirium-audit-v1:<content_sha256>`, which the API checks. */
export interface AgentAttestation {
  /** Stellar address (G...) of the key that signs. */
  key: string;
  /** Signature in base64. */
  signature: string;
  /** Free label, up to 64 characters. */
  id?: string;
}

/**
 * The APP's key (never the user's) that signs each receipt. With it, the receipt shows
 * which key issued it, and the signature covers the context.
 */
export interface ReceiptAttester {
  publicKey: string;
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
  id?: string;
}

/** Shortcut for a Keypair from @stellar/stellar-sdk, or anything with publicKey() and sign(). */
export function keypairAttester(
  keypair: { publicKey(): string; sign(data: any): Uint8Array },
  id?: string,
): ReceiptAttester {
  return { publicKey: keypair.publicKey(), sign: (m) => keypair.sign(m), id };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/**
 * The `content_sha256` that the API computes: the normalized `hash` if there is one, or
 * the SHA-256 of `JSON.stringify(record)`. Works in Node 22+ and in the browser.
 */
export async function receiptContentSha256(
  input: Pick<AuditAnchorInput, "hash" | "record">,
): Promise<string> {
  if (typeof input.hash === "string") {
    return input.hash.replace(/^sha-?256:/i, "").toLowerCase();
  }
  if (input.record && typeof input.record === "object") {
    const data = new TextEncoder().encode(JSON.stringify(input.record));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
    return bytesToHex(new Uint8Array(digest));
  }
  throw new Error("receiptContentSha256: pass `hash` or `record`.");
}

/** Signs a receipt with the app's key, the way the API checks it. */
export async function attestReceipt(
  input: Pick<AuditAnchorInput, "hash" | "record">,
  attester: ReceiptAttester,
): Promise<AgentAttestation> {
  const sha = await receiptContentSha256(input);
  const signature = await attester.sign(new TextEncoder().encode(`nirium-audit-v1:${sha}`));
  return {
    key: attester.publicKey,
    signature: bytesToBase64(signature),
    ...(attester.id ? { id: attester.id } : {}),
  };
}

/** Post-quantum signature of the receipt with the app's ML-DSA-65 key, over the same statement. */
export async function attestPqReceipt(
  input: Pick<AuditAnchorInput, "hash" | "record">,
  pqAttester: PqReceiptAttester,
): Promise<PqAttestation> {
  const sha = await receiptContentSha256(input);
  const signature = await pqAttester.sign(new TextEncoder().encode(`nirium-audit-v1:${sha}`));
  return { alg: "ml-dsa-65", key: bytesToBase64(pqAttester.publicKey), signature: bytesToBase64(signature) };
}

export function createNiriumAdapter(config: NiriumAdapterConfig) {
  const network = config.network ?? DEFAULTS.network;
  const agentBaseUrl = (
    config.agentBaseUrl ??
    (isPubnet(network) ? DEFAULTS.pubnetAgent : DEFAULTS.testnetAgent)
  ).replace(/\/$/, "");
  const rpcUrl =
    config.rpcUrl ?? (isPubnet(network) ? DEFAULTS.pubnetRpc : DEFAULTS.testnetRpc);
  const baseFetch = config.fetchImpl ?? fetch;

  // The x402 client reads the 402, signs the auth entry and retries.
  const x402 = new (X402ClientClass as any)().register(
    "stellar:*",
    new (ExactStellarScheme as any)(config.signer, { url: rpcUrl }),
  );
  const paidFetch = wrapFetchWithPayment(baseFetch, x402) as typeof fetch;

  /**
   * A fetch that pays. On a 402 it pays and sends the request again; any other answer
   * passes through. The facilitator pays the network fee, so the wallet needs no XLM.
   */
  async function x402Fetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await paidFetch(url, init);
    } catch (e) {
      // In a browser, a CSP block, a CORS block and a service that is down all give the
      // same "Failed to fetch", without saying which host failed. Naming the host turns
      // an afternoon of guessing into one line of configuration.
      const msg = e instanceof Error ? e.message : String(e);
      if (/failed to fetch|networkerror|load failed/i.test(msg)) {
        throw new Error(
          `${msg}: the browser could not reach ${url}. Check connect-src in your CSP, `
          + "and that the server's CORS exposes PAYMENT-REQUIRED and allows PAYMENT-SIGNATURE "
          + "and Access-Control-Expose-Headers.",
        );
      }
      throw e;
    }
  }

  /**
   * @deprecated Closed since 1 Dec 2026: the API answers 410 on both networks without
   * charging, so this always throws. Kept so that existing code still compiles. Use
   * getPremiumMarket().
   */
  async function getPremiumSignals(): Promise<unknown> {
    const res = await x402Fetch(`${agentBaseUrl}/api/v1/premium/signals`);
    if (!res.ok) throw new Error(`premium/signals answered HTTP ${res.status}`);
    return res.json();
  }

  /** The paid market endpoint, 0.05 USDC per call. Works on testnet and mainnet. */
  async function getPremiumMarket(): Promise<unknown> {
    const res = await x402Fetch(`${agentBaseUrl}/api/v1/premium/market`);
    if (!res.ok) throw new Error(`premium/market answered HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Anchors a receipt on IPFS and returns its CID. Moves no funds and costs nothing.
   * Signed when `attester` is set. Anchor hashes, not personal data.
   */
  async function anchorAuditRecord(input: AuditAnchorInput): Promise<{ cid: string } & Record<string, unknown>> {
    const agent =
      input.agent ?? (config.attester ? await attestReceipt(input, config.attester) : undefined);
    const pq =
      input.pq ?? (config.pqAttester ? await attestPqReceipt(input, config.pqAttester) : undefined);
    // The API only takes `pq` next to an ed25519 signature from the account that registered the key.
    if (pq && !agent) {
      throw new Error("anchorAuditRecord: the post-quantum signature (pq) needs `attester` or `agent` next to it.");
    }
    const res = await baseFetch(`${agentBaseUrl}/api/audit/log`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...input,
        ...(agent ? { agent } : {}),
        ...(pq ? { pq } : {}),
        network: isPubnet(network) ? "mainnet" : "testnet",
      }),
    });
    if (!res.ok) {
      throw new Error(`audit/log answered HTTP ${res.status}: ${await res.text()}`);
    }
    const out = (await res.json()) as { cid: string } & Record<string, unknown>;
    // If we signed, the API has to confirm the same key. Otherwise the receipt doesn't
    // say what we think it says.
    if (agent && out.attestedBy !== agent.key) {
      throw new Error(
        `audit/log did not confirm the signature of ${agent.key} (attestedBy: ${String(out.attestedBy)}).`,
      );
    }
    // Same for the post-quantum signature: without pqAttested, the receipt has no pq block.
    if (pq && out.pqAttested !== true) {
      throw new Error(
        `audit/log anchored ${String(out.cid)} but did not confirm the post-quantum signature (no pqAttested): that receipt has no pq.`,
      );
    }
    return out;
  }

  /**
   * Reference rate for CETES. No key, no payment. It is a fixed value that Nirium updates
   * by hand, not a live price. Returns null if it can't be read.
   */
  async function getCetesRate(): Promise<number | null> {
    try {
      const res = await baseFetch(`${agentBaseUrl}/api/tickers`, { cache: "no-store" });
      const data: any = await res.json();
      const rate = data?.market?.cetesRate;
      return typeof rate === "number" ? rate : null;
    } catch {
      return null;
    }
  }

  return {
    network,
    agentBaseUrl,
    address: config.signer.address,
    // Payments (x402)
    x402Fetch,
    getPremiumSignals,
    getPremiumMarket,
    // Receipts
    anchorAuditRecord,
    // Public reads
    getCetesRate,
  };
}

export type NiriumAdapter = ReturnType<typeof createNiriumAdapter>;

// ── Receipts for Pollar transactions ─────────────────────────────────────────
//
// Pollar emits `onTransactionStateChange` with `{ step: "success", hash }` for custodial,
// external, passkey and co-signed wallets (Pollar confirms it, and we read it in the code
// of @pollar/core 0.11.4 and 0.12.1-rc.10). It does NOT emit it for x402 payments.
//
// Pollar sends the current state again when you subscribe, so hashes are deduplicated
// inside the process. Not across restarts: the same hash can be anchored twice.
//
// Nobody can guarantee deletion from IPFS, so by default the receipt has only what Pollar
// suggests: chain, network, hash and observedAt.
//
// With `context` it also has what the payer saw BEFORE paying (order, quote, amount, who
// approved), INSIDE the record, never next to it. If the app doesn't give it, nothing is
// anchored: an optional context ends up as a missing one (from pollar-xyz/pollar#95).

/** All we need from Pollar's client. */
export interface PollarTransactionEvents {
  onTransactionStateChange?: (cb: (state: any) => void) => () => void;
}

export interface AnchorOnSuccessOptions {
  /** Chain written in the receipt. Default: "stellar". */
  chain?: string;
  /** Label of the receipt. Default: "pollar-tx". */
  tag?: string;
  /** Clock, for tests. Default: Date.now. */
  now?: () => number;
  /** Called when anchoring fails. Nothing is thrown into Pollar's listener. */
  onError?: (error: unknown, hash: string) => void;
  /**
   * What decides a dispute: what the payer saw before paying (order or quote id, amount,
   * asset, who approved it). It goes inside the record. If you set it and it returns
   * nothing, nothing is anchored and onError gets a MissingReceiptContextError. No
   * personal data.
   */
  context?: (
    state: any,
  ) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;
  /**
   * true: the record has only `contextSha256` (SHA-256 of JSON.stringify of the context).
   * You keep the context and show it when needed.
   */
  contextDigestOnly?: boolean;
}

/** The receipt needed a context and the app gave none: nothing was anchored. */
export class MissingReceiptContextError extends Error {
  readonly hash: string;
  constructor(hash: string) {
    super(`anchorOnTransactionSuccess: no context for ${hash}; the receipt was not anchored.`);
    this.name = "MissingReceiptContextError";
    this.hash = hash;
  }
}

function isNonEmptyObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0;
}

/**
 * Anchors a receipt each time a Pollar transaction reaches `success`. Returns the
 * function that stops listening.
 */
export function anchorOnTransactionSuccess(
  pollar: PollarTransactionEvents,
  adapter: Pick<NiriumAdapter, "anchorAuditRecord" | "network">,
  options: AnchorOnSuccessOptions = {},
): () => void {
  if (typeof pollar.onTransactionStateChange !== "function") {
    throw new Error(
      "anchorOnTransactionSuccess: this Pollar client has no onTransactionStateChange.",
    );
  }
  const seen = new Set<string>();
  const now = options.now ?? Date.now;
  return pollar.onTransactionStateChange((state: any) => {
    if (state?.step !== "success" || typeof state.hash !== "string" || !state.hash) return;
    const hash: string = state.hash;
    if (seen.has(hash)) return;
    seen.add(hash);
    const observedAt = new Date(now()).toISOString();
    Promise.resolve()
      .then(async () => {
        const record: Record<string, unknown> = {
          chain: options.chain ?? "stellar",
          network: isPubnet(adapter.network) ? "mainnet" : "testnet",
          hash,
          observedAt,
        };
        if (options.context) {
          const ctx = await options.context(state);
          if (!isNonEmptyObject(ctx)) throw new MissingReceiptContextError(hash);
          if (options.contextDigestOnly) {
            record.contextSha256 = await receiptContentSha256({ record: ctx });
          } else {
            record.context = ctx;
          }
        }
        return adapter.anchorAuditRecord({ record, txHash: hash, tag: options.tag ?? "pollar-tx" });
      })
      .catch((err) => {
        // On failure the same hash can be tried again when Pollar sends it again.
        seen.delete(hash);
        try {
          options.onError?.(err, hash);
        } catch {
          // an onError that throws must not break Pollar's listener
        }
      });
  });
}
