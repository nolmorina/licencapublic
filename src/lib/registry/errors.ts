/**
 * Failures of the Registry, reduced to the cases the interface explains to a person.
 * The Registry's own error bodies can be stack traces; they are never passed on.
 */
export type RegistryFailure =
  /** The Registry did not answer at all. */
  | "registry_unreachable"
  /** HTTP 500 "Contract deployment failed": the chain is unreachable or the wallet has no funds. */
  | "deployment_failed"
  /** HTTP 500 on an update. Registry v0.0.6 and v0.0.7 fail every PUT; v0.0.5 and v0.0.8 or later do not. */
  | "update_failed"
  /**
   * A write was sent but not answered in time. It may still complete: the Registry's queue was
   * held while the app watched for it, and the record must be checked before trying again.
   */
  | "write_timeout"
  | "not_found"
  | "rejected"
  | "unexpected";

export class RegistryError extends Error {
  constructor(
    public readonly failure: RegistryFailure,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

export const REGISTRY_FAILURE_STATUS: Record<RegistryFailure, number> = {
  registry_unreachable: 503,
  deployment_failed: 502,
  update_failed: 502,
  write_timeout: 504,
  not_found: 404,
  rejected: 400,
  unexpected: 502,
};
