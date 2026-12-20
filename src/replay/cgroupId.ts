/**
 * TEMPORARY: derive a stable cgroup_id from cgroup_path.
 * Remove when the engine ProtoAdapter or daemon supplies cgroup_id.
 *
 * Must stay identical to the local replay mapping (FNV-1a 64-bit, decimal string)
 * so replay/process identity remains stable across the migration.
 */
export function cgroupIdFromPath(cgroupPath: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < cgroupPath.length; i++) {
    hash ^= BigInt(cgroupPath.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return hash.toString(10);
}
