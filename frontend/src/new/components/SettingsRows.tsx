import { useRef, useState, type ReactNode } from 'react';
import { Check, Info, LoaderCircle, RotateCcw } from 'lucide-react';
import { useRowSave, type RowSave, type RowState } from '../lib/settingsRow';
import { Button } from '../ui/button';
import { Card } from '../ui/card';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Switch } from '../ui/switch';

export function SettingsColumns({ left, right }: { left: ReactNode; right: ReactNode }) {
  return (
    <div className="grid items-start gap-5 lg:grid-cols-2">
      <div className="min-w-0 space-y-5">{left}</div>
      <div className="min-w-0 space-y-5">{right}</div>
    </div>
  );
}

export function SettingsGroup({
  title,
  help,
  children,
}: {
  title: string;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-1 px-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {help && <HelpTip label={title}>{help}</HelpTip>}
      </div>
      <Card className="gap-0 divide-y overflow-clip py-0">{children}</Card>
    </section>
  );
}

function HelpTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`About ${label}`}>
          <Info aria-hidden="true" className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="text-sm">
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** One line: label and help on the left, controls on the right, result beside them. */
export function SettingsRow({
  id,
  label,
  htmlFor,
  help,
  detail,
  states = [],
  children,
}: {
  /** An anchor other pages link to. */
  id?: string;
  label: string;
  htmlFor?: string;
  help?: ReactNode;
  detail?: ReactNode;
  states?: RowState[];
  children?: ReactNode;
}) {
  const error = states.find(state => state.phase === 'error');
  const shown = error ?? states.find(state => state.phase === 'saving');
  const saved = shown ? undefined : states.find(state => state.phase === 'saved');
  return (
    <div id={id} className="scroll-mt-20 px-4 py-2">
      <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-1">
        <div className="flex min-w-36 flex-1 flex-col items-start">
          <span className="inline-flex items-center gap-1">
            {htmlFor ? (
              <label htmlFor={htmlFor} className="text-sm font-medium">
                {label}
              </label>
            ) : (
              <span className="text-sm font-medium">{label}</span>
            )}
            {help && <HelpTip label={label}>{help}</HelpTip>}
          </span>
          {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {/* The empty live region stays rendered, without the gap it would add. */}
          <span role="status" className="flex items-center text-muted-foreground empty:-mr-2">
            {shown?.phase === 'saving' && (
              <>
                <LoaderCircle
                  aria-hidden="true"
                  className="size-4 animate-spin motion-reduce:animate-none"
                />
                <span className="sr-only">Saving {label}</span>
              </>
            )}
            {saved && (
              <>
                <Check aria-hidden="true" className="size-4" />
                <span className={saved.message ? 'ml-1 text-sm' : 'sr-only'}>
                  {saved.message || `${label} saved`}
                </span>
              </>
            )}
          </span>
          {children}
        </div>
      </div>
      {error && (
        <p role="alert" className="pb-1 text-sm text-foreground">
          {error.message}
        </p>
      )}
    </div>
  );
}

/** Saves on Enter or when focus leaves; Escape restores the stored value. */
export function TextField<T>({
  id,
  label,
  value,
  parse,
  onSave,
  row,
  numeric = false,
  placeholder,
  className,
  type,
}: {
  id: string;
  label?: string;
  placeholder?: string;
  /** password for a write-only secret. */
  type?: 'password';
  value: string;
  parse: (draft: string) => T;
  onSave: (value: T) => Promise<unknown>;
  row: RowSave;
  numeric?: boolean;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const saving = useRef(false);
  async function commit() {
    if (draft === null || saving.current) return;
    if (draft === value) {
      setDraft(null);
      row.clear();
      return;
    }
    let next: T;
    try {
      next = parse(draft);
    } catch (caught) {
      row.fail(caught instanceof Error ? caught.message : 'Invalid value.');
      return;
    }
    saving.current = true;
    const ok = await row.run(() => onSave(next));
    saving.current = false;
    if (ok) setDraft(null);
  }
  return (
    <Input
      id={id}
      type={type}
      aria-label={label}
      aria-invalid={row.state.phase === 'error' || undefined}
      inputMode={numeric ? 'decimal' : undefined}
      autoComplete="off"
      placeholder={placeholder}
      readOnly={row.state.phase === 'saving'}
      className={`${numeric ? 'w-20 text-right tabular-nums' : 'w-56'} ${className ?? ''}`}
      value={draft ?? value}
      onChange={event => {
        setDraft(event.target.value);
        row.clear();
      }}
      onBlur={() => void commit()}
      onKeyDown={event => {
        if (event.key === 'Enter' && !event.nativeEvent.isComposing) void commit();
        if (event.key === 'Escape') {
          setDraft(null);
          row.clear();
        }
      }}
    />
  );
}

export function TextSetting<T>({
  id,
  label,
  help,
  unit,
  ...field
}: {
  id: string;
  label: string;
  help?: ReactNode;
  unit?: string;
  value: string;
  parse: (draft: string) => T;
  onSave: (value: T) => Promise<unknown>;
  numeric?: boolean;
  placeholder?: string;
  className?: string;
}) {
  const row = useRowSave(label);
  return (
    <SettingsRow label={label} htmlFor={id} help={help} states={[row.state]}>
      <TextField id={id} row={row} {...field} />
      {unit && <span className="w-10 text-sm text-muted-foreground">{unit}</span>}
    </SettingsRow>
  );
}

export function SwitchSetting({
  id,
  label,
  help,
  checked,
  onSave,
}: {
  id: string;
  label: string;
  help?: ReactNode;
  checked: boolean;
  onSave: (value: boolean) => Promise<unknown>;
}) {
  const row = useRowSave(label);
  return (
    <SettingsRow label={label} htmlFor={id} help={help} states={[row.state]}>
      <Switch
        id={id}
        checked={checked}
        disabled={row.state.phase === 'saving'}
        onCheckedChange={value => void row.run(() => onSave(value))}
      />
    </SettingsRow>
  );
}

export function SelectSetting({
  id,
  label,
  help,
  value,
  options,
  onSave,
}: {
  id: string;
  label: string;
  help?: ReactNode;
  value: string;
  options: readonly (readonly [string, string])[];
  onSave: (value: string) => Promise<unknown>;
}) {
  const row = useRowSave(label);
  return (
    <SettingsRow label={label} htmlFor={id} help={help} states={[row.state]}>
      <NativeSelect
        id={id}
        value={value}
        disabled={row.state.phase === 'saving'}
        onChange={event => {
          const next = event.target.value;
          void row.run(() => onSave(next));
        }}
      >
        {options.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </NativeSelect>
    </SettingsRow>
  );
}

/** Loading and failure states shared by every settings data source. */
export function SettingsLoad({
  name,
  error,
  retry,
}: {
  name: string;
  error: string;
  retry: () => void;
}) {
  return error ? (
    <div role="alert" className="flex flex-wrap items-center gap-3 px-4 py-2 text-sm">
      <span>{error}</span>
      <Button variant="default" onClick={retry}>
        <RotateCcw aria-hidden="true" />
        Retry
      </Button>
    </div>
  ) : (
    <p role="status" className="px-4 py-2 text-sm text-muted-foreground">
      Loading {name}…
    </p>
  );
}
