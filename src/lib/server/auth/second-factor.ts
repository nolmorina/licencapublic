/** The submission always requires an authenticator for staff access and approvals. */
export function authenticatorOff(): boolean {
  return false;
}

export function authenticatorSwitchProblem(): string | null {
  return null;
}
