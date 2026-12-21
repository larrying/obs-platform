const MARK_COLORS = ['#632ca6', '#006cc2', '#0b7285', '#9c36b5', '#2b8a3e', '#8a5a00'];

function markColor(name: string) {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return MARK_COLORS[(hash >>> 0) % MARK_COLORS.length];
}

export function EntityMark({ name, kind = 'service' }: { name: string; kind?: 'service' | 'agent' }) {
  const first = Array.from(name.trim())[0] ?? '?';
  return (
    <span className={`entity-mark ${kind}`} style={{ background: markColor(name) }} aria-hidden="true">
      {first.toUpperCase()}
    </span>
  );
}
