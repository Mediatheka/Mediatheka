import { X, type LucideIcon } from 'lucide-react';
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
  icon: Icon,
  endpoint,
  options = false,
  danger = false,
}: {
  label: string;
  help: ReactNode;
  action: string;
  icon: LucideIcon;
  endpoint: string;
  options?: boolean;
  danger?: boolean;
}) {
  const row = useRowSave(label);
  const [open, setOpen] = useState(false);
  const [ignoreErrors, setIgnoreErrors] = useState(false);
  // The trigger only opens the dialog; the dialog's action is the main one. Danger is red in both.
  const variant = danger ? 'destructive' : 'default';
  const trigger = danger ? 'destructive' : 'secondary';
  return (
    <SettingsRow label={label} help={help} states={[row.state]}>
      <AlertDialog
        open={open}
        onOpenChange={next => {
          if (next) {
            setIgnoreErrors(false);
          }
          setOpen(next);
        }}
      >
        <AlertDialogTrigger asChild>
          <Button variant={trigger} disabled={row.state.phase === 'saving'}>
            <Icon aria-hidden="true" />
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
                  checked={ignoreErrors}
                  onCheckedChange={value => setIgnoreErrors(value === true)}
                />
                Ignore missing metadata errors
              </label>
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel variant="secondary">
              <X aria-hidden="true" />
              Cancel
            </AlertDialogCancel>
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
                          })
                        : undefined,
                    }),
                  'Queued, progress is in the header',
                );
              }}
            >
              <Icon aria-hidden="true" />
              {action}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsRow>
  );
}
