import type { ActionsBlock, Block, InputBlock, PlainTextOption, StaticSelect } from '@slack/types';
import { inputBlock, plainText } from './slack-blocks.ts';
export type Choice = { value: string; label: string };
export const selectOptions = (choices: readonly Choice[]): PlainTextOption[] =>
  choices.map((c) => ({ text: plainText(c.label), value: c.value }));
export function selectMenu(
  actionId: string,
  choices: readonly Choice[],
  selected?: string,
): StaticSelect {
  const options = selectOptions(choices);
  return {
    type: 'static_select',
    action_id: actionId,
    options,
    placeholder: plainText('Choose an option'),
    ...(options.find((o) => o.value === selected)
      ? { initial_option: options.find((o) => o.value === selected) }
      : {}),
  };
}
export function formText(
  id: string,
  label: string,
  value: string,
  placeholder?: string,
): InputBlock {
  return inputBlock(id, label, {
    type: 'plain_text_input',
    action_id: 'value',
    ...(value ? { initial_value: value } : {}),
    ...(placeholder ? { placeholder: plainText(placeholder) } : {}),
  });
}
export function formNumber(id: string, label: string, value: string): InputBlock {
  return inputBlock(id, label, {
    type: 'number_input',
    action_id: 'value',
    is_decimal_allowed: false,
    ...(value ? { initial_value: value } : {}),
  });
}
export function formDate(id: string, label: string, value: string): InputBlock {
  return inputBlock(id, label, {
    type: 'datepicker',
    action_id: 'value',
    ...(value ? { initial_date: value } : {}),
  });
}
export const formActions = (...elements: ActionsBlock['elements']): ActionsBlock => ({
  type: 'actions',
  elements,
});
/** Current Slack layout schema; @slack/types has not yet published this block type. */
export interface FormLayout extends Block {
  type: 'layout';
  label: string;
  rows: { items: { block: Block; width?: 'narrow' | 'standard' | 'wide' }[] }[];
  fallback: Block[];
}
export function formRows(label: string, rows: Block[][], fallback: Block[]): FormLayout {
  return {
    type: 'layout',
    label,
    rows: rows.map((row) => ({ items: row.map((block) => ({ block, width: 'narrow' })) })),
    fallback,
  };
}
export const escapeSlackText = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
