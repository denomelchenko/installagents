/** The declarations the two suites read from the styleguide generator, which is JavaScript. */
export type Theme = "light" | "dark";
export interface Token {
  name: string;
  value: string;
  purpose: string;
  measure: string;
}
export const src: string;
export const TOKENS: { primitive: Token[]; semantic: Token[]; component: Token[] };
export const BLOCK: { primitive: string; semantic: string; component: string };
export const RESTATED: string;
export const THEME: Record<Theme, Map<string, string>>;
export const GROUNDS: Record<Theme, { sheet: string; field: string; raised: string }>;
export const VALUE: Map<string, string>;
export function resolve(value: string, depth?: number): string;
export function ratioOn(theme: Theme, token: string, ground: string): number;
export function ratioBetween(theme: Theme, foreground: string, background: string): number;
export function ratio(a: string, b: string): number;
export function r2(a: string, b: string): string;
export function assertDistinctLayers(): void;
export function renderStyleguide(): string;
