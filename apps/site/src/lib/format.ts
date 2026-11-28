export const REPOSITORY_URL = "https://github.com/StrawHat-Luffyyy/AgentFlow";

export const campaignUrl = (dir: string) => `${REPOSITORY_URL}/tree/main/evaluation-results/${dir}`;

export function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
}

export function msRange(min: number, max: number): string {
  return min >= 1000 || max >= 1000 ? `${ms(min)}–${ms(max)}` : `${Math.round(min)}–${Math.round(max)} ms`;
}

export function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

export function interval(value: { estimate: number; lower: number; upper: number }): string {
  return `${pct(value.estimate)} (${pct(value.lower)}–${pct(value.upper)})`;
}

export function count(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString("en-US") : value.toFixed(1);
}

export function outcomes(record: Record<string, number>): string {
  return Object.entries(record)
    .map(([status, n]) => `${status} ${n}`)
    .join(", ");
}

export const shortRevision = (revision: string) => revision.slice(0, 7);
