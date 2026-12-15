import type { Subscription } from '../lib/searchFilters';
import { Switch } from '../ui/switch';

export function FilterSwitches<T extends string>({
  label,
  options,
  labels,
  selected,
  onChange,
  disabled,
}: {
  label: string;
  options: readonly T[];
  labels: Record<T, string>;
  selected: readonly string[];
  onChange: (values: T[]) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="w-full border-t pt-1" disabled={disabled}>
      <legend className="pr-2 text-xs font-medium text-muted-foreground">{label}</legend>
      {options.map(key => (
        <label
          key={key}
          className="flex min-h-9 cursor-pointer items-center justify-between gap-3 text-sm"
        >
          {labels[key]}
          <Switch
            disabled={disabled}
            checked={selected.includes(key)}
            onCheckedChange={checked =>
              onChange(
                options.filter(option => (option === key ? checked : selected.includes(option))),
              )
            }
          />
        </label>
      ))}
    </fieldset>
  );
}
export function SubscriptionSwitches({
  value,
  disabled,
  onChange,
}: {
  value?: Subscription;
  disabled?: boolean;
  onChange: (value?: Subscription) => void;
}) {
  return (
    <FilterSwitches
      label="Subscription"
      options={['yes', 'no'] as const}
      labels={{ yes: 'Subscribed', no: 'Unsubscribed' }}
      disabled={disabled}
      selected={value ? [value] : ['yes', 'no']}
      onChange={values => onChange(values.length === 2 ? undefined : (values[0] ?? 'none'))}
    />
  );
}
