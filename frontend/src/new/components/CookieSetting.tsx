import { useEffect, useState } from 'react';
import type { CookieStateType } from '../../api/loader/loadCookie';
import { requestJson, settingsError } from '../lib/settings';
import { isoDateTime, loadCookieState } from '../lib/settingsApplication';
import { useRowSave } from '../lib/settingsRow';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Textarea } from '../ui/textarea';
import { SettingsLoad, SettingsRow } from './SettingsRows';
import { useConfirm } from './useConfirm';

const endpoint = '/api/appsettings/cookie/';

function CookieDialog({ replace, onSaved }: { replace: boolean; onSaved: () => void }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [shown, setShown] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  function change(next: boolean) {
    if (pending) return;
    setDraft('');
    setShown(false);
    setError('');
    setOpen(next);
  }
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`${replace ? 'Replace' : 'Add'} cookie`}>
          {replace ? 'Replace' : 'Add'}…
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>YouTube cookie</DialogTitle>
          <DialogDescription>
            Paste a Netscape cookie file with its line breaks. Its contents are never shown again
            after saving.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={async event => {
            event.preventDefault();
            if (pending) return;
            setPending(true);
            setError('');
            try {
              await requestJson(endpoint, {
                method: 'PUT',
                body: JSON.stringify({ cookie: draft }),
              });
              setDraft('');
              setShown(false);
              setOpen(false);
              onSaved();
            } catch (caught) {
              setError(settingsError(caught));
            } finally {
              setPending(false);
            }
          }}
        >
          <Textarea
            aria-label="Netscape cookie file"
            className={`max-h-60 min-h-36 font-mono text-xs ${shown ? '' : '[-webkit-text-security:disc]'}`}
            autoComplete="off"
            spellCheck={false}
            value={draft}
            disabled={pending}
            onChange={event => setDraft(event.target.value)}
          />
          {error && (
            <p role="alert" className="text-sm">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShown(!shown)}>
              {shown ? 'Hide text' : 'Show text'}
            </Button>
            <Button type="submit" variant="default" disabled={pending || !draft.trim()}>
              {pending ? 'Saving…' : 'Save cookie'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function cookieDetail(cookie: CookieStateType) {
  if (!cookie.cookie_enabled) return 'Off';
  const checked = cookie.validated ? isoDateTime(cookie.validated) : 'never';
  return cookie.status === false ? `Invalid · checked ${checked}` : `On · checked ${checked}`;
}

export function CookieSetting() {
  const { confirm, dialog } = useConfirm();
  const row = useRowSave('YouTube cookie');
  const [cookie, setCookie] = useState<CookieStateType>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const reload = () => setRevision(value => value + 1);
  useEffect(() => {
    let active = true;
    loadCookieState()
      .then(value => {
        if (!active) return;
        setCookie(value);
        setError('');
      })
      .catch(caught => {
        if (active) setError(settingsError(caught));
      });
    return () => {
      active = false;
    };
  }, [revision]);
  if (error || !cookie) return <SettingsLoad name="cookie status" error={error} retry={reload} />;
  const busy = row.state.phase === 'saving';
  return (
    <SettingsRow label="YouTube cookie" detail={cookieDetail(cookie)} states={[row.state]}>
      {dialog}
      {cookie.cookie_enabled && (
        <>
          <Button
            variant="outline"
            size="sm"
            aria-label="Validate cookie"
            disabled={busy}
            onClick={async () => {
              await row.run(() => requestJson(endpoint, { method: 'POST' }), 'Checked');
              reload();
            }}
          >
            Validate
          </Button>
          <Button
            variant="destructive"
            size="sm"
            aria-label="Revoke cookie"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm({
                  title: 'Revoke the YouTube cookie?',
                  description:
                    'Deletes the stored cookie. Downloads continue without a YouTube session.',
                  actionLabel: 'Revoke',
                }))
              )
                return;
              if (await row.run(() => requestJson(endpoint, { method: 'DELETE' }), 'Revoked'))
                reload();
            }}
          >
            Revoke
          </Button>
        </>
      )}
      <CookieDialog
        replace={cookie.cookie_enabled}
        onSaved={() => void row.run(async () => reload())}
      />
    </SettingsRow>
  );
}
