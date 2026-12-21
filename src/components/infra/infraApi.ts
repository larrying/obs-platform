// Shared infrastructure page types. Runtime data always comes from the
// ComponentSpec endpoints in componentApi.ts; no legacy list payload remains.
export type InfraKind = 'host' | 'db' | 'middleware';

export interface InfraRange {
  from: number;
  to: number;
}
