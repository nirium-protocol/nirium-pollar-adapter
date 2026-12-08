// ───────────────────────────────────────────────────────────────────────────
// nirium-pollar-adapter
//
// Adapter de Nirium para el SDK de Pollar. Expone los nodos software-only de
// Nirium (x402 Settlement + Audit Trail) a una app que ya usa Pollar para el
// onboarding, sin que la app maneje llaves ni entienda x402.
//
//   import { PollarClient } from "@pollar/core";
//   import { createPollarSigner, createNiriumAdapter } from "nirium-pollar-adapter";
//
//   const pollar = new PollarClient({ apiKey });
//   const nirium = createNiriumAdapter({
//     signer:  createPollarSigner(pollar),
//     network: "stellar:pubnet",
//   });
//
//   // Un fetch normal. El 402, la firma y el reintento pasan por debajo.
//   const res  = await nirium.x402Fetch("https://nirium-agent-mainnet.fly.dev/api/v1/premium/signals");
//   const data = await res.json();
//
// POR QUÉ ASÍ: x402 v2 NO es "manda una transferencia y enseña el hash". El
// cliente firma un *auth entry* de Soroban (SEP-43), lo manda en el header
// X-PAYMENT, y el facilitador verifica y liquida — patrocinando los fees
// (`areFeesSponsored: true` en el 402 de Nirium). Por eso aquí no armamos
// transacciones a mano: delegamos en @x402/fetch, igual que el SDK oficial.
//
// ALCANCE (regla de mainnet): x402 y Audit Trail son software-only y
// non-custodial → viven en mainnet hoy. El vault/rebalance y las sesiones MPP
// sostienen fondos de terceros → siguen audit-gated. Ver NiriumMainnet.md.
// ───────────────────────────────────────────────────────────────────────────

import { x402Client as X402ClientClass, wrapFetchWithPayment } from "@x402/fetch";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { Address, StrKey, rpc, xdr } from "@stellar/stellar-sdk";
import type { SignAuthEntry, SignTransaction } from "@stellar/stellar-sdk/contract";

// ── Config ───────────────────────────────────────────────────────────────────

export type StellarNetwork = "stellar:testnet" | "stellar:pubnet";

/**
 * Signer SEP-43 que consume x402. `signTransaction` es opcional para clientes;
 * lo único indispensable es `signAuthEntry`. Sirve igual para cuentas G y C.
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
  // El SDF no corre RPC público de mainnet: soroban.stellar.org NO existe.
  pubnetRpc: "https://soroban-rpc.mainnet.stellar.gateway.fm",
};

const isPubnet = (n: StellarNetwork) => n === "stellar:pubnet";

// ── Signer respaldado por Pollar ─────────────────────────────────────────────

/** Lo que devuelve `PollarClient.signAuthEntry` (@pollar/core ≥ 0.11). */
export type PollarSignAuthEntryOutcome =
  | { status: "signed"; signedAuthEntry: string }
  | { status: "error"; details?: string }
  | { signedAuthEntry: string; signerAddress?: string };

/**
 * Superficie mínima que necesitamos del cliente de Pollar. Se declara por
 * duck-typing a propósito: @pollar/core sigue moviéndose y no queremos atarnos
 * a una versión concreta.
 */
export interface PollarLikeClient {
  address?: string;
  walletAddress?: string;
  getAuthState?: () => any;
  /**
   * OJO: la firma de Pollar NO es la de SEP-43. Pide `validUntilLedger` (en vez
   * de networkPassphrase/address) y responde un outcome con `status`.
   */
  signAuthEntry?: (
    entryXdr: string,
    options: { validUntilLedger: number },
  ) => Promise<PollarSignAuthEntryOutcome>;
  signTransaction?: SignTransaction;
  signTx?: (unsignedXdr: string) => Promise<unknown>;
}

export interface PollarSignerOptions {
  /** Fuerza la dirección del pagador si el cliente aún no la expone. */
  address?: string;
  /** Red usada para leer el último ledger. Default: stellar:testnet. */
  network?: StellarNetwork;
  /** Soroban RPC para leer el último ledger. Default: el público de la red. */
  rpcUrl?: string;
  /**
   * Ledgers que la firma sigue siendo válida. Default 120 (~10 min a 5 s por
   * ledger) — con margen para la latencia del facilitador sin dejar una firma
   * viva de más.
   */
  validityLedgers?: number;
}

const MISSING_SIGN_AUTH_ENTRY =
  "El cliente de Pollar no expone signAuthEntry(). Está disponible desde " +
  "@pollar/core 0.11 — actualiza el paquete. Mientras tanto puedes pasar tu " +
  "propio signer a createNiriumAdapter({ signer }).";

// ── Los dos dialectos de "firmar un auth entry" ──────────────────────────────
//
// El mismo nombre, dos contratos incompatibles, y ninguno está mal:
//
//   stellar-sdk (`AssembledTransaction.signAuthEntries` → `authorizeEntry`)
//     manda el **HashIdPreimage** —lo que se va a hashear— y espera de vuelta
//     la **firma cruda** en base64. Él arma el entry final.
//
//   Pollar (`POST /tx/sign-auth-entry`)
//     espera el **SorobanAuthorizationEntry** completo y devuelve el **entry
//     ya firmado**, porque su backend valida el árbol de invocación contra el
//     allowlist antes de firmar — y para eso necesita ver el entry, no un hash.
//
// Sin traducir, su backend responde `SOROBAN_AUTH_ENTRY_INVALID: entryXdr is
// not a valid SorobanAuthorizationEntry` — que se lee como "el XDR viene roto"
// cuando en realidad viene bien, solo que es de otro tipo.
//
// El preimage trae nonce, expiración e invocación; lo único que le falta al
// entry es la dirección del firmante, que sí tenemos. Así que la reconstrucción
// es exacta: el hash que Pollar firma es idéntico al que el SDK espera.

/** ¿Este base64 es un HashIdPreimage de autorización Soroban? */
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

/** Rearma el entry sin firmar que el preimage describe. */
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
        // Sin firmar: es justo lo que Pollar va a llenar.
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: pre.invocation(),
  });
}

/**
 * Saca los 64 bytes de la firma ed25519 del entry que devolvió Pollar.
 * El campo `signature` es un ScVal y su forma depende de la cuenta: para una
 * cuenta clásica es un vec con un mapa `{ public_key, signature }`, pero se
 * aceptan también el mapa suelto y los bytes pelones para no romperse si
 * cambian la envoltura.
 */
function extractEd25519Signature(v: xdr.ScVal): Buffer {
  let node = v;
  if (node.switch().name === "scvVec") {
    const items = node.vec() ?? [];
    if (items.length !== 1) {
      throw new Error(
        `Pollar devolvió ${items.length} firmas en el auth entry; se esperaba 1.`,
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
    throw new Error("El auth entry firmado por Pollar no trae campo `signature`.");
  }
  if (node.switch().name === "scvBytes") return node.bytes();
  throw new Error(
    `Forma inesperada en la firma del auth entry de Pollar: ${node.switch().name}.`,
  );
}

/**
 * Envuelve un cliente de Pollar como signer SEP-43 para x402.
 *
 * Traduce entre los dos contratos: x402 pide SEP-43
 * (`signAuthEntry(xdr, { networkPassphrase, address }) → { signedAuthEntry }`),
 * y Pollar pide `signAuthEntry(xdr, { validUntilLedger }) → { status, … }`.
 * El `validUntilLedger` se calcula leyendo el último ledger de la red.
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
      // @pollar/core ≥ 0.11: la wallet vive en la sesión autenticada.
      authState?.session?.wallet?.address ??
      authState?.walletAddress ??
      authState?.address;
    if (!address) {
      throw new Error(
        "No hay wallet conectada en Pollar. Llama a login() antes de pagar, o " +
          "pasa { address } a createPollarSigner().",
      );
    }
    return address;
  };

  const signAuthEntry: SignAuthEntry = async (payload) => {
    if (typeof pollar.signAuthEntry !== "function") {
      throw new Error(MISSING_SIGN_AUTH_ENTRY);
    }
    const signerAddress = resolveAddress();

    // El SDK de Stellar manda un preimage; un llamador directo puede mandar el
    // entry. Se distinguen decodificando, no adivinando por el contenido.
    const preimage = asSorobanAuthPreimage(payload);

    let entryXdr: string;
    let validUntilLedger: number;
    if (preimage) {
      entryXdr = entryFromPreimage(preimage, signerAddress).toXDR("base64");
      // La expiración la fijó el SDK y viaja DENTRO del hash que se firma:
      // pedirle a Pollar otra distinta produciría una firma que no valida.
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
        `Pollar rechazó la firma del auth entry: ${outcome.details ?? "sin detalle"}`,
      );
    }
    const signedAuthEntry = (outcome as { signedAuthEntry?: string }).signedAuthEntry;
    if (!signedAuthEntry) {
      throw new Error("Pollar no devolvió signedAuthEntry.");
    }

    // Camino directo (nos dieron un entry): se devuelve tal cual.
    if (!preimage) return { signedAuthEntry, signerAddress };

    // Camino del SDK: hay que devolver la firma cruda, no el entry.
    const signed = xdr.SorobanAuthorizationEntry.fromXDR(signedAuthEntry, "base64");
    const creds = signed.credentials().address();
    const usedLedger = creds.signatureExpirationLedger();
    if (usedLedger !== validUntilLedger) {
      // Si su backend recortó la ventana, firmó otro hash y la firma no valida.
      // Vale más un error claro aquí que un `txBadAuth` diez pasos después.
      throw new Error(
        `Pollar firmó con expiración ${usedLedger} en vez de ${validUntilLedger}; `
        + "la firma no correspondería al pago. Sube el tope en Auth Policy → Signature validity.",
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

  // signTransaction es opcional para clientes x402; solo lo pasamos si existe.
  if (typeof pollar.signTransaction === "function") {
    signer.signTransaction = pollar.signTransaction.bind(pollar);
  }

  return signer;
}

/** ¿Este signer ya puede pagar? Útil para deshabilitar el botón en la UI. */
export function canSignX402(pollar: PollarLikeClient): boolean {
  return typeof pollar.signAuthEntry === "function";
}

// ── Fondeo diferido ("Deferred mode" de Pollar) ──────────────────────────────
//
// En modo Deferred, Pollar crea la wallet on-chain al hacer login pero SIN
// fondear su reserva de XLM — existe, pero no puede sostener nada más allá de
// lo que Pollar mismo patrocina (p.ej. una trustline de sus assets por
// defecto, vía sponsored reserves). `POST /v3/wallets/fund` (antes `/v1/wallets/activate`) paga esa
// reserva (~1 XLM base + 0.5 XLM por cada asset configurado en tu Dashboard)
// cuando ocurre el evento de negocio que lo justifica — nunca antes, y nunca
// desde el navegador: el endpoint exige la SECRET key (Pollar lo dice
// explícito: exponerla del lado del cliente compromete toda la app).
//
// OJO, esto NO es un requisito para pagar con x402 vía este adapter. Un
// signAuthEntry() firma sin que la cuenta necesite reserva propia — el
// facilitador patrocina el fee de red, y la trustline que sostiene el saldo
// puede llegar patrocinada por Pollar también. Verificado en la práctica, no
// asumido: una wallet a 0 XLM completó un pago x402 real, liquidado y
// confirmado en Horizon (ver examples/spike-19). Esta función existe para lo
// que SÍ necesita la reserva propia de la cuenta — recibir XLM nativo,
// sostener subentries no patrocinados, o simplemente que el estado de tu app
// coincida con lo que Pollar considera "wallet activada".
//
// Nota sobre la tabla de códigos: la "Deferred Flow Guide" y la referencia
// "Pollar Server API" de docs.pollar.xyz no coinciden entre sí (402 vs 403,
// 503 vs 502 para el mismo caso) — probablemente una de las dos quedó
// desactualizada. Por eso esta función no interpreta el código HTTP más allá
// de 200 (éxito) y 409 (ya activada, docs.pollar.xyz: "safe to ignore, treat
// as success" — coincide en ambas fuentes): para cualquier otro caso propaga
// el `code` que Pollar mande, en vez de asumir un significado fijo por número.

export interface ActivateWalletOptions {
  /** Secret key de Pollar (sec_testnet_… / sec_mainnet_…). SOLO backend — nunca la mandes al navegador. */
  secretKey: string;
  /** Base URL del servidor de Pollar. Default: https://server.api.pollar.xyz. */
  baseUrl?: string;
  /** fetch a envolver (para tests o runtimes sin fetch global). */
  fetchImpl?: typeof fetch;
}

export interface ActivateWalletResult {
  /** `true` si esta llamada fondeó la reserva; `false` si ya estaba fondeada (idempotente, HTTP 409). */
  activated: boolean;
  /** Reserva de XLM fondeada, tal como la reporta Pollar. Solo viene cuando `activated` es `true` en esta llamada. */
  amount?: string;
  /** `true` si Pollar encoló la petición (HTTP 202, wallet co-firmada o self-custody): el usuario la aprueba en su próxima sesión. */
  queued?: boolean;
}

/** Pollar rechazó la activación con un código que no es "ya estaba activa". */
export class PollarActivationError extends Error {
  constructor(
    message: string,
    /** El `code` que mandó Pollar (p.ej. "WALLET_NOT_FOUND", "FORBIDDEN"), o "UNKNOWN" si no vino. */
    public readonly code: string,
    /** El status HTTP real de la respuesta. */
    public readonly status: number,
  ) {
    super(message);
    this.name = "PollarActivationError";
  }
}

/**
 * Fondea la reserva de XLM on-chain de una wallet de Pollar en modo Deferred
 * (`POST /v3/wallets/fund`). Llamar SOLO desde tu backend — la secret key
 * nunca debe llegar al navegador.
 *
 * Cuándo llamarla: no hay un "evento de negocio" natural en un flujo x402 puro
 * como si lo hay en KYC — el disparador razonable es justo después del login,
 * antes de mostrar el botón de pago, para que la primera petición del usuario
 * no se tope con una cuenta a medio activar. Si tu app ya cobra sin problema
 * con la wallet a 0 XLM (el caso común, ver la nota arriba), puedes no
 * llamarla nunca; queda disponible para cuando sí la necesites.
 */
export async function activateWallet(
  publicKey: string,
  options: ActivateWalletOptions,
): Promise<ActivateWalletResult> {
  if (!StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error(`activateWallet: "${publicKey}" no es una dirección Stellar G... válida.`);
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
    // Cuerpo vacío o no-JSON — se maneja abajo con el status solo.
  }

  if (res.status === 200 && body?.success !== false) {
    // Pollar v3 devuelve content.startingBalance (verificado en testnet 2026-10-31); `amount` era el nombre de v1.
    return { activated: true, amount: body?.content?.startingBalance ?? body?.content?.amount };
  }
  if (res.status === 202) {
    return { activated: false, queued: true };
  }
  if (res.status === 409) {
    return { activated: false };
  }
  throw new PollarActivationError(
    `Pollar rechazó la activación de ${publicKey}: HTTP ${res.status} ${body?.code ?? "(sin código)"}`,
    body?.code ?? "UNKNOWN",
    res.status,
  );
}

// ── Adapter ──────────────────────────────────────────────────────────────────

export interface NiriumAdapterConfig {
  /** Signer SEP-43 — normalmente createPollarSigner(pollarClient). */
  signer: ClientStellarSigner;
  /** CAIP-2. Default: stellar:testnet. */
  network?: StellarNetwork;
  /** Base URL del agente. Default: el box de la red elegida. */
  agentBaseUrl?: string;
  /** Soroban RPC. Default: público de la red elegida. */
  rpcUrl?: string;
  /** fetch a envolver (para tests o runtimes sin fetch global). */
  fetchImpl?: typeof fetch;
  /**
   * Llave de la app para firmar cada recibo (ver keypairAttester). Opcional.
   * Corre donde viva esa llave, normalmente tu servidor, no el navegador.
   */
  attester?: ReceiptAttester;
  /**
   * Llave post-cuántica (ML-DSA-65) de la app, ver mlDsa65Attester. Opcional y
   * solo junto con `attester`: firma el mismo enunciado. Cuenta solo si la
   * cuenta del `attester` registró esta llave antes del recibo
   * (`nirium pq register`, nirium-cli 4.2.0+).
   */
  pqAttester?: PqReceiptAttester;
}

export interface AuditAnchorInput {
  /** sha-256 hex (64 chars), con o sin prefijo "sha-256:". */
  hash?: string;
  /** JSON pequeño (≤8KB). No metas datos personales: IPFS no se borra. */
  record?: Record<string, unknown>;
  /**
   * Metadato del nodo, FUERA de la firma. Lo que tenga que probarse (el pago,
   * la orden, la cotización) va dentro de `record`, no aquí.
   */
  txHash?: string;
  tag?: string;
  /** Quién declara el registro. Si no se pasa y hay `attester`, se firma solo. */
  agent?: AgentAttestation;
  /** Firma post-cuántica ya hecha (attestPqReceipt). Si no se pasa y hay `pqAttester`, se firma sola. */
  pq?: PqAttestation;
}

/** Segunda firma, ML-DSA-65 (NIST FIPS 204), sobre el mismo `nirium-audit-v1:<content_sha256>`. */
export interface PqAttestation {
  alg: "ml-dsa-65";
  /** Llave pública ML-DSA-65 en base64 (1,952 bytes). */
  key: string;
  /** Firma en base64 (3,309 bytes). */
  signature: string;
}

/** La llave post-cuántica de la APP. Nunca la del usuario. */
export interface PqReceiptAttester {
  /** Llave pública ML-DSA-65 cruda. */
  publicKey: Uint8Array;
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

/**
 * Llave ML-DSA-65 a partir de una semilla de 32 bytes (Uint8Array o 64 hex),
 * la misma que guarda `nirium pq keygen`. La semilla no sale de este proceso.
 */
export async function mlDsa65Attester(seed: Uint8Array | string): Promise<PqReceiptAttester> {
  const bytes = typeof seed === "string" ? hexToBytes(seed) : seed;
  if (bytes.length !== 32) throw new Error("mlDsa65Attester: la semilla debe tener 32 bytes (64 hex).");
  const { ml_dsa65 } = await import("@noble/post-quantum/ml-dsa.js");
  const { publicKey, secretKey } = ml_dsa65.keygen(bytes);
  return { publicKey, sign: (m: Uint8Array) => ml_dsa65.sign(m, secretKey) };
}

function hexToBytes(hex: string): Uint8Array {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error("mlDsa65Attester: la semilla debe tener 64 caracteres hex.");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Firma ed25519 sobre `nirium-audit-v1:<content_sha256>`, la que verifica el nodo. */
export interface AgentAttestation {
  /** Dirección Stellar (G...) de la llave que firma. */
  key: string;
  /** Firma en base64. */
  signature: string;
  /** Etiqueta libre, máximo 64 caracteres. */
  id?: string;
}

/**
 * La llave de la APP (nunca la del usuario) con la que se firma cada recibo.
 * Con ella el recibo dice quién lo emitió, y el contexto queda dentro de lo firmado.
 */
export interface ReceiptAttester {
  publicKey: string;
  sign(message: Uint8Array): Uint8Array | Promise<Uint8Array>;
  id?: string;
}

/** Atajo para un Keypair de @stellar/stellar-sdk (u otro con publicKey() y sign()). */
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
 * El `content_sha256` que calcula el nodo: el `hash` normalizado si viene, si no
 * sha-256 de `JSON.stringify(record)`. Funciona en Node 22+ y en el navegador.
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
  throw new Error("receiptContentSha256: pasa `hash` o `record`.");
}

/** Firma un recibo con la llave de la app, tal como lo verifica el nodo. */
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

/** Firma post-cuántica del recibo con la llave ML-DSA-65 de la app, sobre el mismo enunciado. */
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

  // El cliente x402 negocia el 402, firma el auth entry y reintenta solo.
  const x402 = new (X402ClientClass as any)().register(
    "stellar:*",
    new (ExactStellarScheme as any)(config.signer, { url: rpcUrl }),
  );
  const paidFetch = wrapFetchWithPayment(baseFetch, x402) as typeof fetch;

  /**
   * fetch con pago automático. Si el recurso responde 402, se paga y se
   * reintenta; si responde 200, pasa directo. Los fees los patrocina el
   * facilitador — la wallet del usuario no necesita XLM para el gas.
   */
  async function x402Fetch(url: string, init?: RequestInit): Promise<Response> {
    try {
      return await paidFetch(url, init);
    } catch (e) {
      // En el navegador un bloqueo de CSP, uno de CORS y un servicio caído dan
      // el MISMO "Failed to fetch" sin decir a quién no se pudo llegar — y esa
      // es justo la única pista que los distingue. Nombrar el host convierte
      // media tarde de adivinanzas en una línea de configuración.
      const msg = e instanceof Error ? e.message : String(e);
      if (/failed to fetch|networkerror|load failed/i.test(msg)) {
        throw new Error(
          `${msg} — el navegador no pudo alcanzar ${url}. Revisa connect-src del CSP, `
          + "y que el servidor exponga PAYMENT-REQUIRED y acepte PAYMENT-SIGNATURE "
          + "y Access-Control-Expose-Headers en su CORS.",
        );
      }
      throw e;
    }
  }

  /**
   * Atajo tipado a los endpoints premium del agente.
   *
   * TESTNET ONLY: las señales las produce el loop autónomo, que no corre en
   * el box de mainnet — ahí un guard de capacidad responde 501 ANTES del
   * cobro (agregado el 6-ago-2026, ver `capabilityGuard` en el agente), así
   * que no se cobra, pero tampoco hay señales. Para verificar el pago en
   * mainnet usa getPremiumMarket().
   */
  async function getPremiumSignals(): Promise<unknown> {
    const res = await x402Fetch(`${agentBaseUrl}/api/v1/premium/signals`);
    if (!res.ok) throw new Error(`premium/signals respondió HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Atajo tipado al estado de mercado premium. A diferencia de
   * getPremiumSignals(), no depende del loop autónomo — funciona y cobra
   * igual en testnet y en mainnet.
   */
  async function getPremiumMarket(): Promise<unknown> {
    const res = await x402Fetch(`${agentBaseUrl}/api/v1/premium/market`);
    if (!res.ok) throw new Error(`premium/market respondió HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Ancla evidencia en IPFS (Audit Trail Node). Software-only: no firma, no
   * mueve fondos, funciona en mainnet hoy. Se anclan HASHES, no PII.
   */
  async function anchorAuditRecord(input: AuditAnchorInput): Promise<{ cid: string } & Record<string, unknown>> {
    const agent =
      input.agent ?? (config.attester ? await attestReceipt(input, config.attester) : undefined);
    const pq =
      input.pq ?? (config.pqAttester ? await attestPqReceipt(input, config.pqAttester) : undefined);
    // El nodo solo acepta `pq` junto a una firma ed25519, de la cuenta que registró la llave.
    if (pq && !agent) {
      throw new Error("anchorAuditRecord: la firma post-cuántica (pq) necesita `attester` o `agent` junto a ella.");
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
      throw new Error(`audit/log respondió HTTP ${res.status}: ${await res.text()}`);
    }
    const out = (await res.json()) as { cid: string } & Record<string, unknown>;
    // Si firmamos, el nodo tiene que confirmar la misma llave; si no, el recibo
    // no dice lo que creemos que dice.
    if (agent && out.attestedBy !== agent.key) {
      throw new Error(
        `audit/log no confirmó la firma de ${agent.key} (attestedBy: ${String(out.attestedBy)}).`,
      );
    }
    // Lo mismo con la firma post-cuántica: sin pqAttested el recibo quedó sin el bloque pq.
    if (pq && out.pqAttested !== true) {
      throw new Error(
        `audit/log ancló ${String(out.cid)} pero no confirmó la firma post-cuántica (sin pqAttested): ese recibo no lleva pq.`,
      );
    }
    return out;
  }

  /**
   * Tasa CETES de referencia (lectura pública, sin key ni pago).
   * Sale de /api/tickers, que la publica en ambos boxes — /api/loop/status no
   * sirve en mainnet porque ahí el loop autónomo está apagado.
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
    // Settlement (x402) — mainnet
    x402Fetch,
    getPremiumSignals,
    getPremiumMarket,
    // Audit Trail — mainnet
    anchorAuditRecord,
    // Lecturas públicas
    getCetesRate,
  };
}

export type NiriumAdapter = ReturnType<typeof createNiriumAdapter>;

// ── Recibos de transacciones de Pollar ───────────────────────────────────────
//
// Pollar emite `onTransactionStateChange` con `{ step: "success", hash }` para
// wallets custodiales, externas, passkey y co-firmadas (lo confirma Pollar y se
// leyo en el codigo de @pollar/core 0.11.4 y 0.12.1-rc.10). NO se emite para
// pagos x402: esos recibos los ancla este adapter por su cuenta.
//
// Al suscribirse, Pollar reenvia el estado actual, y un reinicio del proceso lo
// reenvia otra vez. Por eso se deduplica por hash dentro del proceso. No hay
// deduplicacion entre reinicios: un mismo hash puede anclarse dos veces.
//
// Lo que entra a IPFS no se borra, asi que por defecto el recibo lleva solo lo
// minimo que Pollar sugiere: chain, network, hash y observedAt.
//
// Con `context`, el recibo lleva ademas lo que el pagador vio ANTES de pagar
// (orden, cotizacion, monto, quien aprobo), DENTRO del registro anclado, nunca
// al lado. Si la app no lo da, no se ancla nada: un contexto opcional termina
// siendo un contexto que falta (punto de pollar-xyz/pollar#95).

/** Lo unico que se necesita del cliente de Pollar. */
export interface PollarTransactionEvents {
  onTransactionStateChange?: (cb: (state: any) => void) => () => void;
}

export interface AnchorOnSuccessOptions {
  /** Cadena que se escribe en el recibo. Default: "stellar". */
  chain?: string;
  /** Etiqueta del recibo en Audit Trail. Default: "pollar-tx". */
  tag?: string;
  /** Reloj, para pruebas. Default: Date.now. */
  now?: () => number;
  /** Se llama si el anclaje falla. El listener de Pollar nunca lanza. */
  onError?: (error: unknown, hash: string) => void;
  /**
   * Contexto del pago, el que decide una disputa: lo que el pagador vio antes de
   * pagar (id de orden o cotización, monto, activo, quién aprobó). Va dentro del
   * registro. Si se pasa y devuelve vacío, no se ancla y onError recibe
   * MissingReceiptContextError. Nada de datos personales: IPFS no se borra.
   */
  context?: (
    state: any,
  ) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;
  /**
   * true: el registro lleva solo `contextSha256` (sha-256 de JSON.stringify del
   * contexto). Tú guardas el contexto y lo muestras cuando haga falta.
   */
  contextDigestOnly?: boolean;
}

/** El recibo pedía contexto y la app no lo dio: no se ancló nada. */
export class MissingReceiptContextError extends Error {
  readonly hash: string;
  constructor(hash: string) {
    super(`anchorOnTransactionSuccess: no hay contexto para ${hash}; no se ancló el recibo.`);
    this.name = "MissingReceiptContextError";
    this.hash = hash;
  }
}

function isNonEmptyObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0;
}

/**
 * Ancla un recibo en Audit Trail cada vez que una transaccion de Pollar llega a
 * `success`. Devuelve la funcion para dejar de escuchar.
 */
export function anchorOnTransactionSuccess(
  pollar: PollarTransactionEvents,
  adapter: Pick<NiriumAdapter, "anchorAuditRecord" | "network">,
  options: AnchorOnSuccessOptions = {},
): () => void {
  if (typeof pollar.onTransactionStateChange !== "function") {
    throw new Error(
      "anchorOnTransactionSuccess: este cliente de Pollar no tiene onTransactionStateChange.",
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
        // Si falla, se permite reintentar con el mismo hash cuando Pollar lo reenvie.
        seen.delete(hash);
        try {
          options.onError?.(err, hash);
        } catch {
          // un onError que lanza no debe romper el listener de Pollar
        }
      });
  });
}
