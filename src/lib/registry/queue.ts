/**
 * The sequential writers: ONE QUEUE PER REGISTRY.
 *
 * A Registry does not support parallel registrations: it numbers versions by counting rows in a
 * file and signs every transaction with one wallet. Every create and update sent to a Registry
 * passes through that Registry's queue and is awaited before the next one starts. Reads do not
 * queue.
 *
 * Two Registries (two issuers, two wallets) are independent: their queues run at the same time,
 * each strictly one write at a time. The queue key is the Registry's base URL (see
 * `createRegistryClient`); a caller that gives no key uses the "default" queue.
 *
 * The queues are per process, which is correct for one application server in front of the
 * Registries. They live on globalThis so that a second import of this module shares them.
 */
type Task<T> = () => Promise<T>;

interface QueueState {
  tail: Promise<unknown>;
  pending: number;
}

export const DEFAULT_QUEUE = "default";

const g = globalThis as unknown as { __registryWriteQueues?: Map<string, QueueState> };
const queues: Map<string, QueueState> = (g.__registryWriteQueues ??= new Map());

function queueOf(key: string): QueueState {
  let state = queues.get(key);
  if (!state) {
    state = { tail: Promise.resolve(), pending: 0 };
    queues.set(key, state);
  }
  return state;
}

/** Run `task` after every write already queued for the same Registry (`key`) has settled. */
export function enqueueWrite<T>(task: Task<T>, key: string = DEFAULT_QUEUE): Promise<T> {
  const state = queueOf(key);
  state.pending += 1;
  const run = state.tail.then(task, task);
  state.tail = run.catch(() => undefined).finally(() => {
    state.pending -= 1;
  });
  return run;
}

/** Writes waiting or running, this one included: for one Registry, or for all when no key is given. */
export function pendingWrites(key?: string): number {
  if (key !== undefined) return queues.get(key)?.pending ?? 0;
  let total = 0;
  for (const state of queues.values()) total += state.pending;
  return total;
}
