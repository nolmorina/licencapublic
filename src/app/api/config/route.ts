import type { PublicConfig } from "@/lib/api-types";
import { serverConfig } from "@/lib/config";
import { json } from "@/lib/server/http";
import { trustedIssuers } from "@/lib/server/service";

export async function GET() {
  const cfg = serverConfig();
  const body: PublicConfig = {
    chainId: cfg.chainId,
    chainName: cfg.chainName,
    rpcUrl: cfg.publicChainRpcUrl || "/api/rpc",
    rpcRelayed: cfg.publicChainRpcUrl === "",
    explorerUrl: cfg.explorerUrl,
    issuers: await trustedIssuers(),
    publicBaseUrl: cfg.publicBaseUrl,
  };
  return json(body);
}
