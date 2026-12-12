/**
 * Server-side configuration, read from the environment (.env). Nothing here is a secret: the
 * application never holds a wallet's private key; only the Registry containers do.
 *
 * Each issuer has its own Registry and its own wallet. The nurses' chamber (`oik`) keeps the
 * original variables (REGISTRY_URL, ISSUER_WALLET_ADDRESS); the doctors' chamber (`omk`) has the
 * same with a _DOCTORS suffix.
 */
import { ISSUER_IDS, type IssuerId } from "./licence/profile";
import type { Address } from "./registry/tar-id";

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() !== "" ? v.trim() : fallback;
}

/** Address of the first prefunded account of the local chain (the nurses' public test key in the compose file). */
export const LOCAL_CHAIN_WALLET = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
/** Address of the second prefunded account of the local chain (the doctors' public test key in the compose file). */
export const LOCAL_CHAIN_WALLET_2 = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";

/** Where each issuer's settings come from, and their local-chain defaults. */
const ISSUER_ENV: Record<IssuerId, { registryUrl: [string, string]; wallet: [string, string] }> = {
  oik: { registryUrl: ["REGISTRY_URL", "http://localhost:8080"], wallet: ["ISSUER_WALLET_ADDRESS", LOCAL_CHAIN_WALLET] },
  omk: { registryUrl: ["REGISTRY_URL_DOCTORS", "http://localhost:8081"], wallet: ["ISSUER_WALLET_ADDRESS_DOCTORS", LOCAL_CHAIN_WALLET_2] },
};

/** The local test chain's id: the only chain on which the public test wallets may be assumed. */
export const LOCAL_CHAIN_ID = 31337;

/** A setting the app cannot run without is missing or malformed. The message names it; it holds no secret. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface IssuerConfig {
  id: IssuerId;
  /** This issuer's own Registry. */
  registryUrl: string;
  /** The wallet this issuer's Registry signs with: its trust anchor for verification. Lower case. */
  wallet: Address;
}

export interface ServerConfig {
  /** Every issuer, by id. */
  issuers: Record<IssuerId, IssuerConfig>;
  chainId: number;
  /** RPC endpoint the server uses, and the target of the read-only /api/rpc relay. */
  chainRpcUrl: string;
  /** RPC endpoint handed to browsers. Empty means "use this app's /api/rpc relay". */
  publicChainRpcUrl: string;
  /** Block explorer base URL, or empty when there is none worth linking to. */
  explorerUrl: string;
  chainName: string;
  /**
   * Key material for encrypting the staff's two-factor secrets (APP_SECRET). Empty means "use the
   * key file data/app-secret.key", which is allowed on the local chain only: on any other chain
   * the office refuses with ConfigError when it needs the key (auth/secret.ts), and /api/health
   * reports it; verification, which never needs it, keeps working.
   */
  appSecret: string;
  /** Token of the "system" actor for scripts and tests (SERVICE_TOKEN). Empty: that path does not exist. */
  serviceToken: string;
  /** Base URL printed in verification links and QR codes. Empty means "derive from the request". */
  publicBaseUrl: string;
  /** The app's own PostgreSQL database (accounts, audit log, phone bindings; never licence data). */
  databaseUrl: string;
}

/**
 * The app's settings. Throws ConfigError when a chamber's wallet address is missing on any chain
 * other than the local one (where the public test wallets are the defaults): on a testnet a
 * silent fallback to the public anvil addresses would make every genuine record "untrusted". Also
 * when it IS one of those two public addresses there: their private keys are known to everyone.
 */
export function serverConfig(): ServerConfig {
  const chainId = Number(env("CHAIN_ID", String(LOCAL_CHAIN_ID)));
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new ConfigError("CHAIN_ID must be a positive whole number");
  const local = chainId === LOCAL_CHAIN_ID;
  // Like the chain's public test wallets, the database's local default applies on the local chain only.
  const databaseUrl = env("DATABASE_URL", local ? "postgres://licenca:licenca-local@localhost:5432/licenca" : "");
  if (!databaseUrl) throw new ConfigError(`DATABASE_URL must be set on chain ${chainId}: the local database default applies on chain ${LOCAL_CHAIN_ID} only`);
  const appSecret = env("APP_SECRET", "");
  if (appSecret && appSecret.length < 32) throw new ConfigError("APP_SECRET must be at least 32 characters (e.g. the output of `openssl rand -hex 32`)");
  const serviceToken = env("SERVICE_TOKEN", "");
  if (serviceToken && serviceToken.length < 32) throw new ConfigError("SERVICE_TOKEN must be at least 32 characters, or empty to turn the service path off");
  const issuers = Object.fromEntries(ISSUER_IDS.map((id) => {
    const e = ISSUER_ENV[id];
    const [walletVar, localWallet] = e.wallet;
    const wallet = env(walletVar, local ? localWallet : "").toLowerCase();
    if (!wallet) throw new ConfigError(`${walletVar} must be set on chain ${chainId}: the public local-chain wallet is only a default on chain ${LOCAL_CHAIN_ID}`);
    if (!/^0x[0-9a-f]{40}$/.test(wallet)) throw new ConfigError(`${walletVar} is not an address (0x followed by 40 hex digits)`);
    // As the Registry's entrypoint refuses the public keys off the local chain: anyone holds their
    // private keys, so a record "deployed by" them proves nothing on a real network.
    if (!local && (wallet === LOCAL_CHAIN_WALLET || wallet === LOCAL_CHAIN_WALLET_2))
      throw new ConfigError(`${walletVar} is a public local-chain test wallet: on chain ${chainId} each chamber needs its own new wallet`);
    return [id, {
      id,
      registryUrl: env(...e.registryUrl).replace(/\/+$/, ""),
      wallet: wallet as Address,
    } satisfies IssuerConfig];
  })) as Record<IssuerId, IssuerConfig>;
  return {
    issuers,
    chainId,
    chainRpcUrl: env("CHAIN_RPC_URL", "http://localhost:8545"),
    publicChainRpcUrl: env("PUBLIC_CHAIN_RPC_URL", ""),
    explorerUrl: env("EXPLORER_URL", local ? "http://localhost:5100" : "https://shadownet.explorer.etherlink.com").replace(/\/+$/, ""),
    chainName: env("CHAIN_NAME", local ? "Local test chain" : chainId === 127823 ? "Etherlink Shadownet testnet" : `Chain ${chainId}`),
    appSecret,
    serviceToken,
    publicBaseUrl: env("PUBLIC_BASE_URL", "").replace(/\/+$/, ""),
    databaseUrl,
  };
}
