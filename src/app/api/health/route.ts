import type { Health } from "@/lib/api-types";
import { ConfigError, LOCAL_CHAIN_ID } from "@/lib/config";
import { ISSUER_IDS, type IssuerId } from "@/lib/licence/profile";
import { authenticatorSwitchProblem } from "@/lib/server/auth/second-factor";
import { ping } from "@/lib/server/db";
import { hostIsLoopback, json } from "@/lib/server/http";
import { StateFileError } from "@/lib/server/state";
import { backends, knownProfiles, walletChecks } from "@/lib/server/service";

const nonNull = (value: string | null): string[] => (value === null ? [] : [value]);

const perIssuer = <T,>(value: T) => Object.fromEntries(ISSUER_IDS.map((id) => [id, value])) as Record<IssuerId, T>;

/**
 * Public: the office's and the verifier's pages, the Docker healthcheck and the seed read the
 * booleans (registries, chain, chainMatches, wallets, database) and the profile ids (public in
 * /api/config too). The `problems` TEXT is for the operator (it names settings, files and wallets):
 * only a request addressed to this machine's own name gets it; anyone else gets one generic
 * "setup_problem" per problem, so the count is all they learn.
 */
function forCaller(request: Request, problems: string[]): string[] {
  return hostIsLoopback(request) ? problems : problems.map(() => "setup_problem");
}

export async function GET(request: Request) {
  let ready: ReturnType<typeof backends>;
  try {
    ready = backends();
  } catch (err) {
    // A setting the app cannot run with (for example ISSUER_WALLET_ADDRESS missing on a testnet):
    // report it plainly instead of failing every request without a reason.
    if (!(err instanceof ConfigError)) throw err;
    const body: Health = {
      registries: perIssuer(false), chain: false, chainMatches: false, profiles: perIssuer(null), wallets: perIssuer(null),
      database: false, problems: forCaller(request, [err.message, ...nonNull(authenticatorSwitchProblem())]),
    };
    return json(body, 503);
  }
  const { cfg, registries, chain } = ready;
  const problems: string[] = [];
  const [registryUp, chainId, profiles, wallets, database] = await Promise.all([
    Promise.all(ISSUER_IDS.map((id) => registries[id].ping())),
    chain.chainId().catch(() => null),
    knownProfiles().catch((err: unknown) => {
      problems.push(err instanceof StateFileError ? err.message : "The app's state file cannot be read");
      return perIssuer<string | null>(null);
    }),
    walletChecks().catch(() => perIssuer<boolean | null>(null)),
    ping(),
  ]);
  if (!cfg.appSecret && cfg.chainId !== LOCAL_CHAIN_ID)
    problems.push(`APP_SECRET is not set: required on chain ${cfg.chainId} (it encrypts the staff's two-factor secrets). The Chamber office cannot sign anyone in until it is set.`);
  const ignoredSwitch = authenticatorSwitchProblem();
  if (ignoredSwitch) problems.push(ignoredSwitch);
  if (!database)
    problems.push("The app's database (DATABASE_URL) is not reachable: the Chamber office cannot sign anyone in. Verification is not affected. Start it with \"npm run registry:up\".");
  for (const id of ISSUER_IDS)
    if (wallets[id] === false)
      problems.push(`${id}: the profile's contract is not owned by the configured wallet (${cfg.issuers[id].wallet}); the Registry signs with another key`);
  const body: Health = {
    registries: Object.fromEntries(ISSUER_IDS.map((id, i) => [id, registryUp[i]])) as Record<IssuerId, boolean>,
    chain: chainId !== null,
    chainMatches: chainId === cfg.chainId,
    profiles,
    wallets,
    database,
    problems: forCaller(request, problems),
  };
  return json(body);
}
