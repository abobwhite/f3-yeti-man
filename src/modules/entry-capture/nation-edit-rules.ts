import { z } from 'zod';
import { jsonFingerprint } from '../../shared/json-fingerprint.ts';
import type { NationWeatherRead } from '../../shared/nation-weather.ts';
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
export function canFillMissingNationTemperature(weather: NationWeatherRead) {
  return (
    weather.status === 'review' &&
    (weather.reason === 'MISSING' || weather.reason === 'UNAVAILABLE')
  );
}
export function nationFactFingerprint(value: { fetchedAt?: Date; [key: string]: unknown }): string {
  const { fetchedAt: _time, ...facts } = value;
  return jsonFingerprint(facts);
}

/** Safe durable result codes; upstream error text never becomes a user-facing message. */
export function nationEditFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'NATION_EDIT_REVIEW_REQUIRED';
  if (error.message === 'no-local-attendees') return 'NO_LOCAL_ATTENDEES';
  if (error.message === 'User is not an eligible local workspace member.')
    return 'NATION_LOCAL_MEMBER_REQUIRED';
  return /^[A-Z][A-Z0-9_]{0,89}$/.test(error.message)
    ? error.message
    : 'NATION_EDIT_REVIEW_REQUIRED';
}
