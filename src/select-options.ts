import { CommandError } from "./protocol.ts";

// A long country list would flood the reply, so an error names this many options and counts the rest.
const listedOptionCount = 20;

export interface SelectOption {
  index: number;
  label: string;
  value: string;
  isDisabled: boolean;
}

export type SelectReading =
  | { isSelect: true; isMultiple: boolean; options: SelectOption[] }
  | { isSelect: false; tagName: string };

// Runs inside the page, so it can only use what it is passed. A label stands for the field it names, as it does
// when Patchright selects.
export function readSelectInPage(element: Element): SelectReading {
  const select = element instanceof HTMLLabelElement ? (element.control ?? element) : element;
  if (!(select instanceof HTMLSelectElement)) return { isSelect: false, tagName: select.localName };
  return {
    isSelect: true,
    isMultiple: select.multiple,
    options: [...select.options].map((option) => ({
      index: option.index,
      label: option.label,
      value: option.value,
      isDisabled:
        option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
    })),
  };
}

// The label is what a snapshot shows, so it wins when one option's label is another option's value.
export function matchOptions(options: SelectOption[], wanted: string[], targetName: string): SelectOption[] {
  const enabled = options.filter((option) => !option.isDisabled);
  return wanted.map((word) => {
    const match =
      enabled.find((option) => option.label === word.trim()) ?? enabled.find((option) => option.value === word);
    if (match !== undefined) return match;
    const isDisabled = options.some((option) => option.label === word.trim() || option.value === word);
    throw new CommandError(
      "bad_args",
      `${isDisabled ? `option ${JSON.stringify(word)} is disabled` : `no option ${JSON.stringify(word)}`} in ${targetName}`,
      enabled.length === 0 ? "it has no option to select yet" : `options: ${listOptions(enabled)}`,
    );
  });
}

function listOptions(options: SelectOption[]): string {
  const listed = options
    .slice(0, listedOptionCount)
    .map(({ label, value }) =>
      label === value ? JSON.stringify(label) : `${JSON.stringify(label)} (value ${JSON.stringify(value)})`,
    )
    .join(", ");
  return options.length > listedOptionCount
    ? `${listed}, and ${options.length - listedOptionCount} more of ${options.length}`
    : listed;
}
