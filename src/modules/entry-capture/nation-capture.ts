import type { createNationEntryProvider } from '../entry-ledger/nation-entries.ts';

export type { NationReadToken } from '../entry-ledger/nation-entries.ts';
export type { NationInput } from '../entry-ledger/nation-entry-rules.ts';
export type { NationReference } from '../entry-ledger/nation-reference.ts';
/** Ingestion requests capture; the ledger owns all entry facts and transaction effects. */
export function createNationCapture(ledger: ReturnType<typeof createNationEntryProvider>) {
  return { beginNationRead: ledger.begin, acceptNationFacts: ledger.accept };
}
