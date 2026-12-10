import { X, type LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Textarea } from '../ui/textarea';
import { errorMessage } from '../videoMetadata';

// One admin-only text form behind a button: the dialog keeps its own value, pending state and error.
// The admin-only trigger uses the secondary look; the submit is the dialog's main action, so it is
// primary. Both share one icon.
export function AdminFormDialog({
  trigger,
  icon: Icon,
  title,
  description,
  label,
  placeholder,
  submit,
  pendingSubmit,
  failure,
  multiline = false,
  onSubmit,
}: {
  trigger: string;
  icon: LucideIcon;
  title: string;
  description: string;
  label: string;
  placeholder?: string;
  submit: string;
  pendingSubmit: string;
  failure: string;
  multiline?: boolean;
  onSubmit: (value: string) => Promise<void>;
}) {
  const fieldId = useId();
  const errorId = useId();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const send = async () => {
    if (pending || !value.trim()) return;
    setPending(true);
    setError('');
    try {
      await onSubmit(value.trim());
      setValue('');
      setOpen(false);
    } catch (caught) {
      setError(errorMessage(caught, failure));
    } finally {
      setPending(false);
    }
  };
  const fieldProps = {
    id: fieldId,
    value,
    placeholder,
    'aria-invalid': error ? true : undefined,
    'aria-describedby': error ? errorId : undefined,
  };
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        setOpen(next);
        if (!next) setError('');
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary">
          <Icon aria-hidden="true" />
          {trigger}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={event => {
            event.preventDefault();
            void send();
          }}
        >
          <Label className="sr-only" htmlFor={fieldId}>
            {label}
          </Label>
          {multiline ? (
            <Textarea rows={5} {...fieldProps} onChange={event => setValue(event.target.value)} />
          ) : (
            <Input {...fieldProps} onChange={event => setValue(event.target.value)} />
          )}
          {error && (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="secondary">
                <X aria-hidden="true" />
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" variant="default" disabled={pending || !value.trim()}>
              <Icon aria-hidden="true" />
              {pending ? pendingSubmit : submit}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
