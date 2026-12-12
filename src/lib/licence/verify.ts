/**
 * Independent verification. Runs unchanged in the browser and in Node.
 *
 * A record is authentic when SHA-256(JCS(payload)) equals the checksum that the TAR's smart
 * contract holds for that version, read over RPC. The Registry is used only as the place the
 * payload is fetched from; its own `checksum` field is displayed as a claim and never trusted.
 *
 * Beyond the hash comparison, three more questions are answered from the chain:
 *  - Is this the latest version? `totalVersions()` comes from the contract, so a Registry (or a
 *    holder) presenting an old version of a since-revoked licence is caught.
 *  - Who anchored it? The trust anchors are a LIST of issuers (the chambers), each with its own
 *    wallet and its own TAR Profile. The contract must have been deployed by one of those wallets:
 *    its address must be the one that wallet's deployment produces (see `deploymentNonce`), and
 *    `owner()` must name that same wallet. The record's @context must be THAT issuer's TAR Profile,
 *    which is itself verified the same way, and the record's `@type` must be that issuer's type.
 *    Anyone can run a Registry, or write a contract that claims to be owned by a chamber; neither
 *    can produce a contract at an address derived from a chamber's wallet. A record anchored by
 *    one chamber under the other chamber's profile, or of the other chamber's type, is untrusted.
 *  - Is the licence in force? Read from the verified payload: status and validity dates.
 *
 * Before any of the content is looked at, one more question: has the Chamber withdrawn the record
 * from public view (`./withdrawal`)? A withdrawal notice is itself a TAR and counts only when it is
 * verified exactly like a licence: deployed by the SAME Chamber wallet that deployed the licence's
 * contract, its content matching its own contract (latest version), shaped as a notice, and naming
 * exactly this licence. The server only supplies the notice; this code decides. A notice that fails
 * any of this is ignored: it can neither hide a licence nor make one look valid.
 */
import { digestPayload, sameChecksum, type Hex } from "../registry/canonical";
import { ChainError, deploymentNonce, type ChainFailure, type ChainReader } from "../registry/chain";
import { isTarId, parseTarId, sameTar, type Address } from "../registry/tar-id";
import { profileShapeFor, walletFromDid, type IssuerId, type LicenceProfile } from "./profile";
import { isExpired, isNotYetValid, issuerOfLicence, licencePayloadSchema, type LicencePayload } from "./types";
import { withdrawalPayloadSchema, type WithdrawalCategory } from "./withdrawal";

/** The one answer the verifier sees. */
export const VERDICTS = [
  "valid",        // authentic, issued by one of the trusted chambers, in force today
  "not_yet_valid",// authentic, but its validity has not started
  "expired",      // authentic, but past its validity date
  "suspended",    // authentic, currently suspended
  "revoked",      // authentic, permanently revoked
  "withdrawn",    // the issuing Chamber withdrew the record from public view (verified notice); nothing about it is shown
  "tampered",     // the content does not match what was anchored
  "untrusted",    // anchored, but not by a trusted chamber, or not under that chamber's profile and type
  "not_found",    // no such record
  "unverifiable", // the check could not be completed; never shown as authentic
] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Why, in machine terms. The interface translates these. */
export type VerdictReason =
  | "ok"
  | "file_mismatch"          // the presented file differs from the anchored version
  | "registry_mismatch"      // what the Registry serves differs from the anchored version
  | "invalid_id"
  | "wrong_chain"            // the id names another chain than this verifier is configured for
  | "no_contract"
  | "no_such_version"
  | "unknown_issuer"         // not deployed by a trusted issuer's wallet, or owner() names another
  | "unknown_profile"        // @context is not the anchoring issuer's profile, or @type is not its type
  | "profile_unverified"     // the profile itself failed its own check
  | "profile_unreadable"     // the profile could not be read, so nothing can be said
  | "not_a_licence"          // authentic, but not shaped like a licence
  | "rpc_unreachable"
  | "registry_unreachable"
  | "registry_behind"        // the contract has more versions than the Registry serves
  | "superseded_unreadable"  // the file is an old version and the current one cannot be read
  | "withdrawn"              // a verified withdrawal notice of the issuing Chamber names this record
  | "withdrawal_unverified"  // the server says the record is withdrawn, but no notice could be verified here
  | "number_mismatch"        // the check began from a typed licence number, and the verified licence carries another
  | "unexpected";

/** The evidence for one version: both hashes, side by side. */
export interface VersionProof {
  version: number;
  payload: unknown;
  /** The JCS string that was hashed. */
  canonical: string;
  bytes: number;
  /** SHA-256 computed here, from the payload. */
  computed: Hex;
  /** getChecksum(version - 1), read from the contract. Null when it could not be read. */
  onChain: Hex | null;
  /** The checksum the Registry reported. Shown for comparison, not used for the verdict. */
  registryClaim: Hex | null;
  match: boolean;
}

export interface TrustEvidence {
  /** owner() of the record's contract. */
  owner: Address | null;
  /**
   * Which transaction of the anchoring issuer's wallet created the contract (its nonce), or null
   * when the contract's address does not derive from any trusted issuer's wallet.
   */
  deployedAtNonce: number | null;
  /** True when a trusted issuer's wallet deployed the contract and owner() names that wallet. */
  ownerTrusted: boolean;
  /**
   * The trusted issuer whose wallet deployed the contract (and whom owner() names); null when none.
   * A record is that issuer's only if `profileTrusted` and `profileVerified` hold as well.
   */
  issuer: IssuerId | null;
  /** The record's @context. */
  profileId: string | null;
  profileTrusted: boolean;
  /** The profile TAR checked against its own contract. Null when not attempted. */
  profileVerified: boolean | null;
  issuerName: { sq: string; en: string } | null;
}

export interface VerificationResult {
  verdict: Verdict;
  reason: VerdictReason;
  tarId: string;
  chainId: number | null;
  contract: Address | null;
  /** Number of versions the contract holds. */
  totalVersions: number | null;
  /** The current version: fetched from the Registry, checked against the contract. */
  latest: VersionProof | null;
  /** The version in a presented credential file, checked against the contract. */
  presented: VersionProof | null;
  /** True when a file was presented and it is an older version than the current one. */
  presentedSuperseded: boolean;
  /** The licence, set only when its content is verified and well-formed. */
  licence: LicencePayload | null;
  /** The verified withdrawal notice, set only when the verdict is `withdrawn`. */
  withdrawal: WithdrawalEvidence | null;
  trust: TrustEvidence;
  /** Where the chain was read from. */
  rpcUrl: string;
  checkedAt: string;
}

/** A version as fetched from wherever the payload is stored. Null means "no such record". */
export interface FetchedVersion {
  version: number;
  data: unknown;
  checksum: string | null;
}

export class PayloadSourceError extends Error {
  constructor() {
    super("payload source unreachable");
    this.name = "PayloadSourceError";
  }
}

/**
 * Thrown by a payload source that refuses to serve a record because, it says, the record was
 * withdrawn (the app's public API answers 410). A claim, not evidence: a verifier that cannot
 * verify a notice for the record reports `unverifiable`, never the content and never `valid`.
 */
export class WithdrawnRecordError extends Error {
  constructor() {
    super("the record was withdrawn from public view");
    this.name = "WithdrawnRecordError";
  }
}

/** A withdrawal notice as fetched from wherever it is stored: its TAR id and its latest version. */
export interface FetchedNotice extends FetchedVersion {
  id: string;
}

/** The evidence for a withdrawal: the notice, checked like a licence. */
export interface WithdrawalEvidence {
  /** The notice's TAR id. */
  noticeId: string;
  /** The notice's own contract. */
  contract: Address;
  date: string;
  category: WithdrawalCategory;
  /** The notice's content against its contract. */
  proof: VersionProof;
  /** Which transaction of the Chamber's wallet deployed the notice's contract. */
  deployedAtNonce: number;
}

/** One trust anchor: an issuer's wallet and the TAR id of its licence profile (null before it is registered). */
export interface TrustedIssuer {
  id: IssuerId;
  wallet: Address;
  profileId: string | null;
  /**
   * The TAR id of the issuer's root asset schema, which its withdrawal notices name as @context.
   * When given, a notice under another @context is not this issuer's. Optional: the notice's
   * @context must in any case be a TAR deployed by the same wallet.
   */
  rootId?: string | null;
}

export interface VerifierDeps {
  chain: ChainReader;
  /** The chain this verifier is configured for. */
  chainId: number;
  /** Trust anchors: every issuer whose records this verifier accepts. */
  trust: TrustedIssuer[];
  /**
   * The withdrawal notice the payload source holds for a record, or null when it knows of none.
   * Throws PayloadSourceError when the source is down. Its answer is verified, never trusted.
   */
  fetchWithdrawal(id: string): Promise<FetchedNotice | null>;
  /** Fetch the latest version of a TAR. Throws PayloadSourceError when the source is down. */
  fetchLatest(id: string): Promise<FetchedVersion | null>;
  now?: () => Date;
}

export interface PresentedCredential {
  version: number;
  data: unknown;
}

const CHAIN_REASON: Record<ChainFailure, VerdictReason> = {
  rpc_unreachable: "rpc_unreachable",
  wrong_chain: "wrong_chain",
  no_contract: "no_contract",
  no_such_version: "no_such_version",
  unexpected: "unexpected",
};

/** Hash a payload and compare it with the contract's checksum for that version. */
export async function proveVersion(
  chain: ChainReader, contract: Address, version: number, payload: unknown, registryClaim: string | null = null,
): Promise<VersionProof> {
  const { canonical, checksum, bytes } = digestPayload(payload);
  const onChain = await chain.checksum(contract, version);
  return {
    version, payload, canonical, bytes, computed: checksum, onChain,
    registryClaim: (registryClaim?.toLowerCase() as Hex | undefined) ?? null,
    match: sameChecksum(checksum, onChain),
  };
}

/**
 * Re-check an edited payload against a checksum already read from the contract. Pure and
 * synchronous: this is what the tamper demonstration runs on every keystroke.
 */
export function recheck(payload: unknown, onChain: Hex | null, version: number): VersionProof {
  const { canonical, checksum, bytes } = digestPayload(payload);
  return { version, payload, canonical, bytes, computed: checksum, onChain, registryClaim: null, match: sameChecksum(checksum, onChain) };
}

export async function verifyLicence(
  tarId: string, deps: VerifierDeps, presented?: PresentedCredential,
): Promise<VerificationResult> {
  const now = deps.now?.() ?? new Date();
  const result: VerificationResult = {
    verdict: "unverifiable", reason: "unexpected", tarId,
    chainId: null, contract: null, totalVersions: null,
    latest: null, presented: null, presentedSuperseded: false, licence: null, withdrawal: null,
    trust: { owner: null, deployedAtNonce: null, ownerTrusted: false, issuer: null, profileId: null, profileTrusted: false, profileVerified: null, issuerName: null },
    rpcUrl: deps.chain.rpcUrl, checkedAt: now.toISOString(),
  };
  const end = (verdict: Verdict, reason: VerdictReason): VerificationResult => ({ ...result, verdict, reason });

  // 1. The id says where to look: which chain, which contract.
  if (!isTarId(tarId)) return end("not_found", "invalid_id");
  const { chainId, contract } = parseTarId(tarId);
  result.chainId = chainId;
  result.contract = contract;
  if (chainId !== deps.chainId) return end("unverifiable", "wrong_chain");

  try {
    // 2. Ask the chain, not the Registry, whether the record exists and how many versions it has.
    if ((await deps.chain.chainId()) !== chainId) return end("unverifiable", "wrong_chain");
    const state = await deps.chain.state(contract);
    result.totalVersions = state.totalVersions;
    result.trust.owner = state.owner;
    // Which trusted wallet produced this contract's address? At most one can, unless two issuers
    // were configured with the same wallet; then the profile below decides between them.
    const anchors: Anchor[] = [];
    for (const issuer of deps.trust) {
      const wallet = issuer.wallet.toLowerCase() as Address;
      const transactions = await deps.chain.transactionCount(wallet);
      const nonce = deploymentNonce(wallet, contract, transactions);
      if (nonce !== null) anchors.push({ issuer: { ...issuer, wallet }, nonce, transactions });
    }
    const owned = anchors.filter((a) => a.issuer.wallet === state.owner);
    result.trust.deployedAtNonce = (owned[0] ?? anchors[0])?.nonce ?? null;
    result.trust.ownerTrusted = owned.length > 0;
    result.trust.issuer = owned[0]?.issuer.id ?? null;

    // 2b. Withdrawn from public view? Checked before anything about the content, so neither a
    // presented file nor an erased stored copy (a tombstone) is read once a verified notice exists.
    // Only a record deployed by a trusted Chamber's wallet can be withdrawn, and only by a notice of
    // that same wallet. Without a notice source the question stays open: never "valid".
    if (owned.length > 0) {
      let notice: FetchedNotice | null;
      try {
        notice = await deps.fetchWithdrawal(tarId);
      } catch {
        return end("unverifiable", "registry_unreachable");
      }
      if (notice) {
        for (const a of owned) {
          const evidence = await verifyWithdrawalNotice(notice, tarId, a.issuer, deps, a.transactions);
          if (evidence) {
            result.withdrawal = evidence;
            result.trust.issuer = a.issuer.id;
            result.trust.deployedAtNonce = a.nonce;
            return end("withdrawn", "withdrawn");
          }
        }
      }
    }

    // 3. A presented file is checked against the contract on its own, before anything is fetched.
    if (presented) {
      if (!Number.isInteger(presented.version) || presented.version < 1 || presented.version > state.totalVersions)
        return end("tampered", "no_such_version");
      result.presented = await proveVersion(deps.chain, contract, presented.version, presented.data);
      if (!result.presented.match) return end("tampered", "file_mismatch");
      result.presentedSuperseded = presented.version < state.totalVersions;
    }

    // 4. The current version. A file that is itself the latest version needs no Registry at all.
    let current: VersionProof;
    if (result.presented && !result.presentedSuperseded) {
      current = result.presented;
    } else {
      let fetched: FetchedVersion | null;
      try {
        fetched = await deps.fetchLatest(tarId);
      } catch (err) {
        if (err instanceof WithdrawnRecordError) return end("unverifiable", "withdrawal_unverified");
        return end("unverifiable", presented ? "superseded_unreadable" : "registry_unreachable");
      }
      if (!fetched) return end("unverifiable", "registry_behind");
      if (fetched.version < state.totalVersions) return end("unverifiable", "registry_behind");
      current = await proveVersion(deps.chain, contract, fetched.version, fetched.data, fetched.checksum);
    }
    result.latest = current;
    if (!current.match) return end("tampered", "registry_mismatch");

    // 5. Who issued it, and under which profile?
    if (!result.trust.ownerTrusted) return end("untrusted", "unknown_issuer");
    const profileId = (current.payload as { "@context"?: unknown } | null)?.["@context"];
    result.trust.profileId = typeof profileId === "string" ? profileId : null;
    // The profile must be the one of the issuer whose wallet anchored the record, not any trusted one.
    const anchor = owned.find((a) => !!result.trust.profileId && !!a.issuer.profileId && sameTar(result.trust.profileId, a.issuer.profileId));
    result.trust.profileTrusted = anchor !== undefined;
    if (!anchor) return end("untrusted", "unknown_profile");
    result.trust.issuer = anchor.issuer.id;
    result.trust.deployedAtNonce = anchor.nonce;
    const profile = await verifyProfile(result.trust.profileId as string, anchor, deps);
    if (profile === "unreadable") return end("unverifiable", "profile_unreadable");
    result.trust.profileVerified = profile !== null;
    if (!profile) return end("untrusted", "profile_unverified");
    result.trust.issuerName = profile["schema:organization"]["schema:name"];

    // 6. Only now is the content read as a licence, and it must be the anchoring issuer's type.
    const parsed = licencePayloadSchema.safeParse(current.payload);
    if (!parsed.success) return end("untrusted", "not_a_licence");
    if (issuerOfLicence(parsed.data) !== anchor.issuer.id) return end("untrusted", "unknown_profile");
    result.licence = parsed.data;
    if (parsed.data.status === "revoked") return end("revoked", "ok");
    if (parsed.data.status === "suspended") return end("suspended", "ok");
    if (isExpired(parsed.data, now)) return end("expired", "ok");
    if (isNotYetValid(parsed.data, now)) return end("not_yet_valid", "ok");
    return end("valid", "ok");
  } catch (err) {
    if (err instanceof ChainError) {
      // "No such record" only when the record's OWN contract was not found (eth_getCode, before its
      // state was read). A missing contract met later (a notice's, a profile's, or this one after
      // its state was read: a node that contradicts itself) says nothing about the record.
      if (err.failure === "no_contract")
        return result.totalVersions === null ? end("not_found", "no_contract") : end("unverifiable", "unexpected");
      // rpc_unreachable, unexpected, wrong_chain, no_such_version: the check could not be completed.
      return end("unverifiable", CHAIN_REASON[err.failure]);
    }
    return end("unverifiable", "unexpected");
  }
}

/** A licence number as typed, compared the way the lookup compares it: trimmed, upper case. */
export function normaliseLicenceNumber(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * `result` held to the licence number the check began from. When someone types a number, the
 * register only suggests which record to check; the verified licence must carry that very number,
 * or the answer is `unverifiable` with reason `number_mismatch` and nothing of the other licence is
 * kept (no licence, no payload). So a register that answers a number with another genuine licence
 * cannot make it look valid. A result without a verified licence is returned unchanged. The same
 * rule as `LicenceVerifier.holding(_:toNumber:)` in the iOS app. `verifyLicence` itself never
 * applies it: a check from a QR code, a link or a file has no typed number.
 */
export function holdToNumber(result: VerificationResult, asked: string): VerificationResult {
  const licence = result.licence;
  if (!licence || normaliseLicenceNumber(licence.licenceNumber) === normaliseLicenceNumber(asked)) return result;
  return {
    ...result, verdict: "unverifiable", reason: "number_mismatch",
    licence: null, latest: null, presented: null, presentedSuperseded: false,
  };
}

interface Anchor {
  /** The trusted issuer, wallet in lower case. */
  issuer: TrustedIssuer;
  /** The wallet's transaction that deployed the record's contract. */
  nonce: number;
  /** The wallet's transaction count when checked. */
  transactions: number;
}

/**
 * The profile is a TAR too, so it is checked the same way: deployed by the anchoring issuer's
 * wallet, its content matching its own contract, shaped as THAT issuer's profile (its `@id`), and
 * naming that wallet as the organisation's key. "unreadable" means the profile's content could not
 * be fetched: that is a failed check, not evidence against the record.
 */
async function verifyProfile(profileId: string, anchor: Anchor, deps: VerifierDeps): Promise<LicenceProfile | null | "unreadable"> {
  const issuer = anchor.issuer.wallet;
  const issuerTransactions = anchor.transactions;
  const { contract } = parseTarId(profileId);
  let state;
  try {
    state = await deps.chain.state(contract);
  } catch (err) {
    if (err instanceof ChainError && err.failure === "no_contract") return null;
    throw err;
  }
  if (state.owner !== issuer || deploymentNonce(issuer, contract, issuerTransactions) === null) return null;
  let fetched: FetchedVersion | null;
  try {
    fetched = await deps.fetchLatest(profileId);
  } catch {
    return "unreadable";
  }
  if (!fetched) return "unreadable";
  if (fetched.version !== state.totalVersions) return fetched.version < state.totalVersions ? "unreadable" : null;
  const proof = await proveVersion(deps.chain, contract, fetched.version, fetched.data);
  if (!proof.match) return null;
  const parsed = profileShapeFor(anchor.issuer.id).safeParse(fetched.data);
  if (!parsed.success) return null;
  const named = walletFromDid(parsed.data["schema:organization"]["tar:organization_key"]["tar:public_key"], deps.chainId);
  return named === issuer ? parsed.data : null;
}

/**
 * Check a withdrawal notice for the licence `licenceId` against the chain, as one issuer's:
 *  - the licence's contract was deployed by that issuer's wallet (its address derives from it);
 *  - the notice's contract was deployed by the SAME wallet, and owner() names it;
 *  - the notice is that contract's latest version and its content matches the checksum there;
 *  - the content is a notice (strict shape), names exactly this licence (any spelling of its id),
 *    and its @context is a TAR deployed by the same wallet (the issuer's root schema when known).
 * Returns the evidence, or null when any of it fails. `transactions` is the wallet's transaction
 * count, read once by the caller (read here when not given). Null comes only from a definitive
 * answer (the content, eth_getCode finding no contract, a real revert, a mismatch); any other chain
 * failure (rpc_unreachable, unexpected) is thrown, so a busy node never makes a notice "ignored".
 */
export async function verifyWithdrawalNotice(
  notice: FetchedNotice, licenceId: string, issuer: TrustedIssuer, deps: Pick<VerifierDeps, "chain" | "chainId">, transactions?: number,
): Promise<WithdrawalEvidence | null> {
  if (!isTarId(notice.id) || !isTarId(licenceId)) return null;
  const { chainId, contract } = parseTarId(notice.id);
  const licence = parseTarId(licenceId);
  if (chainId !== deps.chainId || licence.chainId !== deps.chainId || contract === licence.contract) return null;
  const wallet = issuer.wallet.toLowerCase() as Address;
  const count = transactions ?? (await deps.chain.transactionCount(wallet));
  if (deploymentNonce(wallet, licence.contract, count) === null) return null;
  const nonce = deploymentNonce(wallet, contract, count);
  if (nonce === null) return null;

  const parsed = withdrawalPayloadSchema.safeParse(notice.data);
  if (!parsed.success || !sameTar(parsed.data.licence, licenceId)) return null;
  const context = parseTarId(parsed.data["@context"]);
  if (context.chainId !== deps.chainId || deploymentNonce(wallet, context.contract, count) === null) return null;
  if (issuer.rootId && !sameTar(parsed.data["@context"], issuer.rootId)) return null;

  let state;
  try {
    state = await deps.chain.state(contract);
  } catch (err) {
    if (err instanceof ChainError && err.failure === "no_contract") return null;
    throw err;
  }
  if (state.owner !== wallet || !Number.isInteger(notice.version) || notice.version !== state.totalVersions) return null;
  let proof: VersionProof;
  try {
    proof = await proveVersion(deps.chain, contract, notice.version, notice.data, notice.checksum);
  } catch (err) {
    if (err instanceof ChainError && err.failure === "no_such_version") return null;
    throw err;
  }
  if (!proof.match) return null;
  return { noticeId: notice.id, contract, date: parsed.data.date, category: parsed.data.category, proof, deployedAtNonce: nonce };
}

/** Every version of a TAR, each one checked against the contract: the audit trail. */
export interface TimelineEntry {
  proof: VersionProof;
  licence: LicencePayload | null;
}

/** A licence has a handful of versions. A contract claiming far more is not shown as a history. */
export const MAX_HISTORY = 200;

export async function verifyHistory(
  tarId: string, chain: ChainReader, fetchVersion: (id: string, version: number) => Promise<FetchedVersion | null>,
): Promise<TimelineEntry[]> {
  const { contract } = parseTarId(tarId);
  const { totalVersions } = await chain.state(contract);
  if (totalVersions > MAX_HISTORY) throw new ChainError("unexpected", "Too many versions to list");
  const versions = Array.from({ length: totalVersions }, (_, i) => i + 1);
  return Promise.all(versions.map(async (n) => {
    const fetched = await fetchVersion(tarId, n);
    if (!fetched) {
      const onChain = await chain.checksum(contract, n);
      return { proof: { version: n, payload: null, canonical: "", bytes: 0, computed: "0x" as Hex, onChain, registryClaim: null, match: false }, licence: null };
    }
    const proof = await proveVersion(chain, contract, n, fetched.data, fetched.checksum);
    const parsed = proof.match ? licencePayloadSchema.safeParse(fetched.data) : null;
    return { proof, licence: parsed?.success ? parsed.data : null };
  }));
}
