/** Field-level difference between two payloads, for the version timeline. */
export interface FieldChange {
  /** Dotted path, e.g. "event.reason". */
  path: string;
  before: unknown;
  after: unknown;
}

function flatten(value: unknown, prefix: string, out: Map<string, unknown>) {
  const entries = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null;
  if (entries && entries.length > 0) {
    // A dot inside a key is escaped, so {"a.b": 1} and {a: {b: 1}} give different paths.
    for (const [k, v] of entries) flatten(v, prefix ? `${prefix}.${k.replaceAll(".", "\\.")}` : k.replaceAll(".", "\\."), out);
  } else {
    out.set(prefix, value); // a leaf, an array, or an empty object (which is still something)
  }
}

export function diffPayloads(before: unknown, after: unknown): FieldChange[] {
  const a = new Map<string, unknown>();
  const b = new Map<string, unknown>();
  flatten(before, "", a);
  flatten(after, "", b);
  const changes: FieldChange[] = [];
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (JSON.stringify(x) !== JSON.stringify(y)) changes.push({ path, before: x, after: y });
  }
  return changes.sort((p, q) => p.path.localeCompare(q.path));
}
