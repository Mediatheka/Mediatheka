import { useState, type ReactNode } from 'react';
import { requestJson } from '../lib/settings';
import { useRowSave } from '../lib/settingsRow';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { SettingsRow } from './SettingsRows';

/** Starts a background task after a dialog that explains it and offers its options. */
export function ActionRow({
  label,
  help,
  action,
  endpoint,
  options = false,
  danger = false,
}: {
  label: string;
  help: ReactNode;
  action: string;
  endpoint: string;
  options?: boolean;
  danger?: boolean;
}) {
  const row = useRowSave(label);
  const [open, setOpen] = useState(false);
  const [preferLocal, setPreferLocal] = useState(false);
  const [ignoreErrors, setIgnoreErrors] = useState(false);
  const variant = danger ? 'destructive' : 'default';
  return (
    <SettingsRow label={label} help={help} states={[row.state]}>
      <AlertDialog
        open={open}
        onOpenChange={next => {
          if (next) {
            setPreferLocal(false);
            setIgnoreErrors(false);
          }
          setOpen(next);
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant={variant} size="sm" disabled={row.state.phase === 'saving'}>
            {action}…
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{label}</AlertDialogTitle>
            <AlertDialogDescription>{help}</AlertDialogDescription>
          </AlertDialogHeader>
          {options && (
            <div className="space-y-2 text-sm">
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={preferLocal}
                  onCheckedChange={value => setPreferLocal(value === true)}
                />
                Prefer embedded metadata
              </label>
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={ignoreErrors}
                  onCheckedChange={value => setIgnoreErrors(value === true)}
                />
                Ignore missing metadata errors
              </label>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={variant}
              onClick={event => {
                event.preventDefault();
                if (!event.nativeEvent.isTrusted) return;
                setOpen(false);
                void row.run(
                  () =>
                    requestJson(endpoint, {
                      method: 'POST',
                      body: options
                        ? JSON.stringify({
                            ignore_error: ignoreErrors,
                            prefer_local: preferLocal,
                          })
                        : undefined,
                    }),
                  'Queued, progress is in the header',
                );
              }}
            >
              {action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsRow>
  );
}
