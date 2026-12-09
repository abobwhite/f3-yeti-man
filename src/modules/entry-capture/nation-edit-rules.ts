import { z } from 'zod';
import { jsonFingerprint } from '../../shared/json-fingerprint.ts';
import { scoringTemperature } from '../../shared/temperature-snapshot.ts';

export function parseNationTemperature(raw: unknown): number {
  const text = z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/)
    .parse(raw);
  const value = Number(text);
  scoringTemperature(value);
  return value === 0 ? 0 : value;
}
export function nationFactFingerprint(value: { fetchedAt?: Date; [key: string]: unknown }): string {
  const { fetchedAt: _time, ...facts } = value;
  return jsonFingerprint(facts);
}
