/**
 * Account changes that need two administrators, driven through the route handlers: one admin
 * proposes, another approves with a fresh authenticator code. For the unit tests against the
 * throwaway database (./staff-db).
 */
import { totpCode } from "@/lib/server/auth/crypto";
import { tick, type Client, type Handler } from "./staff-routes";

export interface Admin { client: Client; secret: string }

const routes = async () => ({
  staff: await import("@/app/api/issuer/staff/route"),
  one: await import("@/app/api/issuer/staff/[id]/route"),
  approve: await import("@/app/api/issuer/staff/actions/[id]/approve/route"),
  reject: await import("@/app/api/issuer/staff/actions/[id]/reject/route"),
  cancel: await import("@/app/api/issuer/staff/actions/[id]/cancel/route"),
});
const H = (h: unknown) => h as Handler;

export type Change = { action: "enable" | "reset_password" | "reset_totp" | "disable" } | { action: "role"; role: string };

export async function proposeCreate(a: Admin, input: { username: string; displayName: string; role: string }) {
  return a.client.call(H((await routes()).staff.POST), "POST", "/api/issuer/staff", input);
}

export async function proposeChange(a: Admin, targetId: string, change: Change) {
  return a.client.call(H((await routes()).one.POST), "POST", `/api/issuer/staff/${targetId}`, change, { id: targetId });
}

/** Approve with the next step's code (the clock moves one step first, so the code is unused). */
export async function approveStaff(a: Admin, actionId: string, code?: string) {
  tick();
  return a.client.call(H((await routes()).approve.POST), "POST", `/api/issuer/staff/actions/${actionId}/approve`, { code: code ?? totpCode(a.secret) }, { id: actionId });
}

export async function closeStaff(a: Admin, actionId: string, how: "reject" | "cancel") {
  const r = await routes();
  return a.client.call(H(how === "reject" ? r.reject.POST : r.cancel.POST), "POST", `/api/issuer/staff/actions/${actionId}/${how}`, {}, { id: actionId });
}

export interface ViaTwo {
  account: { id: string; username: string };
  action: Record<string, unknown>;
  /** What the proposer was shown (`create`, `reset_password`). */
  part1?: string;
  /** What the approver was shown. */
  part2?: string;
  /** `${part1}-${part2}`: what the account's owner types, when both parts were issued. */
  initialPassword?: string;
}

type PartBody = { passwordPart?: { part: number; value: string } };

function partOf(body: PartBody, part: 1 | 2): string | undefined {
  if (!body.passwordPart) return undefined;
  if (body.passwordPart.part !== part) throw new Error(`expected password part ${part}, got part ${body.passwordPart.part}`);
  return body.passwordPart.value;
}

async function approveBoth(q: Admin, proposed: { status: number; json: Record<string, unknown>; text: string }, expected: number): Promise<ViaTwo> {
  if (proposed.status !== expected) throw new Error(`proposal refused: ${proposed.status} ${proposed.text}`);
  const part1 = partOf(proposed.json as PartBody, 1);
  const approved = await approveStaff(q, (proposed.json.action as { id: string }).id);
  if (approved.status !== 200) throw new Error(`approval refused: ${approved.status} ${approved.text}`);
  const part2 = partOf(approved.json as PartBody, 2);
  const out = approved.json as unknown as ViaTwo;
  return { account: out.account, action: out.action, part1, part2, ...(part1 && part2 ? { initialPassword: `${part1}-${part2}` } : {}) };
}

/** Proposed by `p`, approved by `q`: the account and both password parts. Throws when either step is refused. */
export async function createViaTwo(p: Admin, q: Admin, input: { username: string; displayName: string; role: string }): Promise<ViaTwo> {
  return approveBoth(q, await proposeCreate(p, input), 201);
}

export async function changeViaTwo(p: Admin, q: Admin, targetId: string, change: Exclude<Change, { action: "disable" }>): Promise<ViaTwo> {
  return approveBoth(q, await proposeChange(p, targetId, change), 202);
}
