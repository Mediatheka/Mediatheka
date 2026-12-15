import { Replace, Plus, EyeOff, Eye, Save, ShieldCheck, ShieldOff } from 'lucide-react';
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
        <Button
          // Replacing overwrites the stored credential, so that flow is destructive; adding is not.
          variant={replace ? 'destructive' : 'secondary'}
          aria-label={`${replace ? 'Replace' : 'Add'} cookie`}
        >
          {replace ? <Replace aria-hidden="true" /> : <Plus aria-hidden="true" />}
          {replace ? 'Replace' : 'Add'}…
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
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
            className={`font-mono ${shown ? '' : '[-webkit-text-security:disc]'}`}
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
            <Button type="button" variant="secondary" onClick={() => setShown(!shown)}>
              {shown ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
              {shown ? 'Hide text' : 'Show text'}
            </Button>
            <Button
              type="submit"
              variant={replace ? 'destructive' : 'default'}
              disabled={pending || !draft.trim()}
            >
              {replace ? <Replace aria-hidden="true" /> : <Save aria-hidden="true" />}
              {pending ? 'Saving…' : replace ? 'Replace cookie' : 'Save cookie'}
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
            variant="secondary"
            aria-label="Validate cookie"
            disabled={busy}
            onClick={async () => {
              await row.run(() => requestJson(endpoint, { method: 'POST' }), 'Checked');
              reload();
            }}
          >
            <ShieldCheck aria-hidden="true" />
            Validate
          </Button>
          <Button
            variant="destructive"
            aria-label="Revoke cookie"
            disabled={busy}
            onClick={async () => {
              if (
                !(await confirm({
                  title: 'Revoke the YouTube cookie?',
                  description:
                    'Deletes the stored cookie. Downloads continue without a YouTube session.',
                  actionLabel: 'Revoke',
                  variant: 'destructive',
                  icon: ShieldOff,
                }))
              )
                return;
              if (await row.run(() => requestJson(endpoint, { method: 'DELETE' }), 'Revoked'))
                reload();
            }}
          >
            <ShieldOff aria-hidden="true" />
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
