export type SurfaceProfile = 'apm' | 'llm';

export function isLlmTraceFilter(value: string): boolean {
  return /\bkind\s*:\s*"?(llm)"?/i.test(value);
}

export function ensureLlmTraceFilter(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return 'kind:llm';
  if (isLlmTraceFilter(trimmed)) return trimmed;
  return `kind:llm ${trimmed}`;
}

export function traceListPath(profile: SurfaceProfile): string {
  return profile === 'llm' ? '/llm/traces' : '/apm/traces';
}

export function traceDetailPath(profile: SurfaceProfile, id: string): string {
  return profile === 'llm'
    ? `/llm/traces/${encodeURIComponent(id)}`
    : `/apm/traces/${encodeURIComponent(id)}`;
}

export function serviceListPath(profile: SurfaceProfile): string {
  return profile === 'llm' ? '/llm/apps' : '/apm/services';
}

export function serviceDetailPath(profile: SurfaceProfile, name: string): string {
  return profile === 'llm'
    ? `/llm/apps/${encodeURIComponent(name)}`
    : `/apm/services/${encodeURIComponent(name)}`;
}

export function monitorsPath(profile: SurfaceProfile): string {
  return profile === 'llm' ? '/llm/monitors' : '/monitors';
}
