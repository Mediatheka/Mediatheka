import { useConfirm } from '../components/useConfirm';
import { useEffect, useState } from 'react';
import useCanManageApp from '../../functions/useCanManageApp';
import useIsAdmin from '../../functions/useIsAdmin';
import type { AppSettingsConfigType } from '../../api/loader/loadAppsettingsConfig';
import { SettingsApplicationSection } from '../components/SettingsApplicationSections';
import {
  isoDateTime,
  loadApplicationSettings,
  validateAppSettings,
  saveApplicationSetting,
} from '../lib/settingsApplication';
import { requestJson, settingsError } from '../lib/settings';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { NativeSelect } from '../ui/native-select';
import { Textarea } from '../ui/textarea';
import { Checkbox } from '../ui/checkbox';
import { ChannelConfiguration, type ConfigValue } from '../components/ChannelConfiguration';
import type { PresetChoice } from '../lib/channelPresets';

type State = {
  settings: AppSettingsConfigType;
  token?: string;
  cookie?: { cookie_enabled: boolean; validated?: number | string; validated_str?: string };
};
const fields = [
  [
    'subscriptions',
    'channel_size',
    'Videos page size',
    'number',
    0,
    'Maximum channel videos checked per subscription scan.',
  ],
  [
    'subscriptions',
    'live_channel_size',
    'Live streams page size',
    'number',
    0,
    'Set to 0 to disable stream scanning.',
  ],
  [
    'subscriptions',
    'shorts_channel_size',
    'Shorts page size',
    'number',
    0,
    'Set to 0 to disable Shorts scanning.',
  ],
  [
    'downloads',
    'limit_speed',
    'Download speed limit (B/s)',
    'number',
    0,
    'Zero or empty disables speed limit.',
  ],
  [
    'downloads',
    'throttledratelimit',
    'Throttled rate limit (B/s)',
    'number',
    0,
    'Restart download when speed drops below limit.',
  ],
  [
    'downloads',
    'sleep_interval',
    'Sleep interval (s)',
    'number',
    0,
    'Randomized by ±50%; 10 seconds minimum recommended.',
  ],
  [
    'downloads',
    'format',
    'Download format',
    'text',
    undefined,
    'yt-dlp -f format selector. See yt-dlp format selection documentation.',
  ],
  ['downloads', 'format_sort', 'Format sort', 'text', undefined, 'yt-dlp --format-sort criteria.'],
  [
    'downloads',
    'extractor_lang',
    'Extractor language',
    'text',
    undefined,
    'Two-letter ISO language code; effective when uploader provides translations.',
  ],
  [
    'downloads',
    'subtitle',
    'Subtitle languages',
    'text',
    undefined,
    'Comma-separated language codes, for example en, de, zh-Hans.',
  ],
  [
    'downloads',
    'pot_provider_url',
    'PO Token Provider URL',
    'text',
    undefined,
    'URL of externally hosted PO Token Provider. Review trusted provider before saving.',
  ],
] as const;
// Fields the shared channel configuration edits instead of the plain setting rows.
const channelConfigKeys = new Set([
  'subscriptions.channel_size',
  'subscriptions.live_channel_size',
  'subscriptions.shorts_channel_size',
  'downloads.format',
]);
const globalTarget = {
  download_format: ['downloads', 'format'],
  integrate_sponsorblock: ['downloads', 'integrate_sponsorblock'],
  subscriptions_channel_size: ['subscriptions', 'channel_size'],
  subscriptions_shorts_channel_size: ['subscriptions', 'shorts_channel_size'],
  subscriptions_live_channel_size: ['subscriptions', 'live_channel_size'],
} as const;
function AdminSettings() {
  const { confirm, dialog } = useConfirm();
  const canAdminister = useIsAdmin();
  const [data, setData] = useState<State>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const [cookieDraft, setCookieDraft] = useState('');
  const [cookieEntry, setCookieEntry] = useState(false);
  const [cookieReveal, setCookieReveal] = useState(false);
  const [tokenVisible, setTokenVisible] = useState(false);
  async function refresh() {
    try {
      const result = canAdminister
        ? await loadApplicationSettings()
        : { settings: validateAppSettings(await requestJson<unknown>('/api/appsettings/config/')) };
      setData(result);
      setError('');
    } catch (caught) {
      setError(settingsError(caught));
    }
  }
  useEffect(() => {
    let active = true;
    (canAdminister
      ? loadApplicationSettings()
      : requestJson<unknown>('/api/appsettings/config/').then(settings => ({
          settings: validateAppSettings(settings),
        }))
    )
      .then(result => {
        if (active) {
          setData(result);
          setError('');
        }
      })
      .catch(caught => {
        if (active) setError(settingsError(caught));
      });
    return () => {
      active = false;
    };
  }, []);
  async function mutate(name: string, action: () => Promise<void>, destructive = false) {
    if (pending) return false;
    setPending(name);
    setError('');
    try {
      if (
        destructive &&
        !(await confirm({
          title: `Confirm ${name}?`,
          description: `Proceed with ${name}. This operation changes stored data.`,
        }))
      )
        return false;
      await action();
      await refresh();
      return true;
    } catch (caught) {
      setError(settingsError(caught));
      return false;
    } finally {
      setPending('');
    }
  }
  async function setConfig(
    group: 'subscriptions' | 'downloads' | 'application',
    key: string,
    value: string | boolean | number | null,
  ) {
    await saveApplicationSetting(group, key, value);
  }
  return (
    <>
      {dialog}
      <p className="text-sm text-muted-foreground">
        Server-wide settings. Secret values stay masked unless revealed.
      </p>
      {error && (
        <p role="alert" className="text-sm text-foreground">
          {error}
        </p>
      )}
      {!data ? (
        error ? (
          <Button variant="default" disabled={!!pending} onClick={() => void refresh()}>
            Retry loading application settings
          </Button>
        ) : (
          <p role="status">Loading application settings…</p>
        )
      ) : (
        <>
          <SettingsApplicationSection title="Subscription scan">
            {fields
              .filter(
                ([group, key]) =>
                  group === 'subscriptions' && !channelConfigKeys.has(`${group}.${key}`),
              )
              .map(([group, key, label, type, min, help]) => (
                <SettingField
                  key={`${group}.${key}`}
                  group={group}
                  name={key}
                  label={label}
                  help={help}
                  type={type}
                  min={min}
                  value={
                    data.settings.subscriptions[key as keyof typeof data.settings.subscriptions] as
                      | number
                      | null
                  }
                  busy={!!pending}
                  onSave={value => mutate(label, () => setConfig(group, key, value))}
                />
              ))}
            {(['auto_start', 'extract_flat'] as const).map(key => (
              <label key={key} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={data.settings.subscriptions[key]}
                  disabled={!!pending}
                  onCheckedChange={checked =>
                    void mutate(key, () => setConfig('subscriptions', key, checked === true))
                  }
                />
                {key === 'auto_start' ? 'Autostart downloads' : 'Fast add'}
              </label>
            ))}
          </SettingsApplicationSection>
          <SettingsApplicationSection title="Channel configuration">
            <ChannelConfiguration
              scope="global"
              values={{
                download_format: data.settings.downloads.format,
                integrate_sponsorblock: data.settings.downloads.integrate_sponsorblock,
                subscriptions_channel_size: data.settings.subscriptions.channel_size,
                subscriptions_shorts_channel_size: data.settings.subscriptions.shorts_channel_size,
                subscriptions_live_channel_size: data.settings.subscriptions.live_channel_size,
              }}
              initialPreset={data.settings.subscriptions.default_preset}
              initialKeepLatest={data.settings.subscriptions.default_keep_latest}
              pending={!!pending}
              error=""
              overwrite={(field, value: ConfigValue) => {
                const [group, key] = globalTarget[field as keyof typeof globalTarget];
                return mutate(field, () => setConfig(group, key, value));
              }}
              applyPreset={(choice: PresetChoice) =>
                mutate('Default preset', async () => {
                  await setConfig('subscriptions', 'default_preset', choice.preset);
                  if (choice.preset === 'keep_latest' && choice.keep_latest)
                    await setConfig('subscriptions', 'default_keep_latest', choice.keep_latest);
                })
              }
            />
          </SettingsApplicationSection>
          <SettingsApplicationSection title="Downloads">
            {fields
              .filter(
                ([group, key]) =>
                  group === 'downloads' &&
                  !channelConfigKeys.has(`${group}.${key}`) &&
                  (canAdminister || key !== 'pot_provider_url'),
              )
              .map(([group, key, label, type, min, help]) => (
                <SettingField
                  key={`${group}.${key}`}
                  group={group}
                  name={key}
                  label={label}
                  help={help}
                  type={type}
                  min={min}
                  value={
                    data.settings.downloads[key as keyof typeof data.settings.downloads] as
                      | string
                      | number
                      | null
                  }
                  busy={!!pending}
                  onSave={value => mutate(label, () => setConfig(group, key, value))}
                />
              ))}
            <label className="grid gap-1 text-sm">
              Embed metadata
              <NativeSelect
                value={String(data.settings.downloads.add_metadata)}
                disabled={!!pending}
                onChange={event =>
                  void mutate('Embed metadata', () =>
                    setConfig(
                      'downloads',
                      'add_metadata',
                      event.target.value === 'simple' ? 'simple' : event.target.value === 'true',
                    ),
                  )
                }
              >
                <option value="false">Off</option>
                <option value="true">Full</option>
                <option value="simple">Simple (download only)</option>
              </NativeSelect>
              <span className="text-xs text-muted-foreground">
                Simple embeds title, artist, description and thumbnail at download time only.
                Refresh leaves existing files untouched. Full also embeds archive data and updates
                files during refresh.
              </span>
            </label>
            {(['subtitle_index', 'integrate_ryd'] as const).map(key => (
              <label key={key} className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={data.settings.downloads[key]}
                  disabled={!!pending}
                  onCheckedChange={checked =>
                    void mutate(key, () => setConfig('downloads', key, checked === true))
                  }
                />
                {key === 'subtitle_index' ? 'Index subtitles' : 'Return YouTube Dislike'}
              </label>
            ))}
            <label className="grid gap-1 text-sm">
              Subtitle source
              <NativeSelect
                value={data.settings.downloads.subtitle_source || 'user'}
                disabled={!!pending}
                onChange={event =>
                  void mutate('Subtitle source', () =>
                    setConfig('downloads', 'subtitle_source', event.target.value),
                  )
                }
              >
                <option value="user">Uploaded</option>
                <option value="auto">Auto-generated fallback</option>
              </NativeSelect>
            </label>
          </SettingsApplicationSection>
          <SettingsApplicationSection title="Application and credentials">
            {canAdminister && (
              <>
                <p className="text-sm">
                  Cookie:{' '}
                  {data.cookie?.cookie_enabled
                    ? `Enabled; last validation ${data.cookie?.validated ? isoDateTime(data.cookie?.validated) : 'Unknown'}`
                    : 'Disabled'}
                </p>
                {cookieEntry ? (
                  <label className="grid gap-1 text-sm">
                    Netscape cookie file
                    {cookieReveal ? (
                      <Textarea
                        aria-label="Netscape cookie file"
                        className="min-h-36 font-mono text-xs"
                        autoComplete="off"
                        value={cookieDraft}
                        onChange={event => setCookieDraft(event.target.value)}
                      />
                    ) : (
                      <Input
                        aria-label="Masked Netscape cookie entry"
                        type="password"
                        readOnly
                        value={cookieDraft}
                        placeholder="Reveal entry to paste multiline Netscape cookies"
                      />
                    )}
                  </label>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Cookie contents never display after entry.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  {!cookieEntry && (
                    <Button
                      variant="outline"
                      aria-expanded={cookieEntry}
                      onClick={() => setCookieEntry(true)}
                    >
                      Enter cookie
                    </Button>
                  )}
                  {cookieEntry && (
                    <>
                      <Button variant="outline" onClick={() => setCookieReveal(!cookieReveal)}>
                        {cookieReveal ? 'Mask cookie entry' : 'Reveal cookie entry'}
                      </Button>
                      <Button
                        variant="default"
                        disabled={!!pending || !cookieDraft}
                        onClick={() =>
                          void mutate('Cookie update', async () => {
                            await requestJson('/api/appsettings/cookie/', {
                              method: 'PUT',
                              body: JSON.stringify({ cookie: cookieDraft }),
                            });
                            setCookieDraft('');
                            setCookieEntry(false);
                            setCookieReveal(false);
                          })
                        }
                      >
                        Save cookie
                      </Button>
                      <Button
                        variant="outline"
                        onClick={() => {
                          setCookieDraft('');
                          setCookieEntry(false);
                          setCookieReveal(false);
                        }}
                      >
                        Cancel
                      </Button>
                    </>
                  )}
                  {data.cookie?.cookie_enabled && (
                    <>
                      <Button
                        variant="default"
                        disabled={!!pending}
                        onClick={() =>
                          void mutate('Cookie validation', () =>
                            requestJson('/api/appsettings/cookie/', { method: 'POST' }).then(
                              () => undefined,
                            ),
                          )
                        }
                      >
                        Validate
                      </Button>
                      <Button
                        variant="destructive"
                        disabled={!!pending}
                        onClick={() =>
                          void mutate(
                            'cookie revoke',
                            () =>
                              requestJson('/api/appsettings/cookie/', { method: 'DELETE' }).then(
                                () => undefined,
                              ),
                            true,
                          )
                        }
                      >
                        Revoke cookie
                      </Button>
                    </>
                  )}
                </div>
                {cookieEntry && (
                  <p className="text-xs text-muted-foreground">
                    Cookie text is obscured while editing. Revealing changes display only. Netscape
                    rows require line breaks.
                  </p>
                )}
                <p className="text-sm">API token</p>
                <div className="flex gap-2">
                  <Input
                    type={tokenVisible ? 'text' : 'password'}
                    readOnly
                    value={data.token ?? ''}
                    aria-label="API token"
                  />
                  <Button variant="outline" onClick={() => setTokenVisible(!tokenVisible)}>
                    {tokenVisible ? 'Hide' : 'Reveal'}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={!!pending}
                    onClick={() =>
                      void mutate(
                        'API token revoke',
                        () =>
                          requestJson('/api/appsettings/token/', { method: 'DELETE' }).then(
                            () => undefined,
                          ),
                        true,
                      )
                    }
                  >
                    Revoke
                  </Button>
                </div>
              </>
            )}
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={data.settings.application.enable_cast}
                disabled={!!pending}
                onCheckedChange={checked =>
                  void mutate('Cast', () =>
                    setConfig('application', 'enable_cast', checked === true),
                  )
                }
              />
              Enable Cast
            </label>
          </SettingsApplicationSection>
        </>
      )}
    </>
  );
}
function SettingsApplication() {
  const canManageApp = useCanManageApp();
  return canManageApp ? <AdminSettings /> : <>App operator access required.</>;
}
function SettingField({
  group,
  name,
  label,
  help,
  type,
  min,
  value,
  busy,
  onSave,
}: {
  group: 'subscriptions' | 'downloads';
  name: string;
  label: string;
  help: string;
  type: 'number' | 'text';
  min?: number;
  value: string | number | null;
  busy: boolean;
  onSave: (value: string | number | null) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(String(value ?? ''));
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const current = String(value ?? '');
  const dirty = draft !== current;
  const id = `${group}-${name}`;
  async function submit() {
    let next: string | number | null = draft;
    if (type === 'number' && draft !== '') {
      const number = Number(draft);
      if (!Number.isSafeInteger(number) || number < (min ?? 0)) {
        setError(`Enter a whole number of at least ${min ?? 0}.`);
        return;
      }
      next = number;
    } else if (!draft) next = null;
    setError('');
    setSaved(false);
    const success = await onSave(next);
    setSaved(success);
    if (!success) setError('Setting was not saved. Check request error above, then retry.');
  }
  return (
    <div className="grid content-start gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <Input
        id={id}
        type={type}
        min={type === 'number' ? min : undefined}
        step={type === 'number' ? 1 : undefined}
        value={draft}
        disabled={busy}
        onChange={event => {
          setDraft(event.target.value);
          setSaved(false);
        }}
      />
      <p className="text-xs text-muted-foreground">
        {help}
        {name === 'format' && (
          <>
            {' '}
            <a
              target="_blank"
              rel="noopener noreferrer"
              href="https://github.com/yt-dlp/yt-dlp?tab=readme-ov-file#format-selection"
              className="underline"
            >
              yt-dlp format selection
            </a>
            .
          </>
        )}
      </p>
      {(dirty || saved) && (
        <div className="flex gap-2">
          <Button
            variant="default"
            size="sm"
            disabled={busy || !dirty}
            onClick={() => void submit()}
          >
            Save
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setDraft(current);
              setError('');
              setSaved(false);
            }}
          >
            Cancel
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-foreground">
          {error}
        </p>
      )}
      {saved && !dirty && (
        <p role="status" className="text-xs">
          Saved.
        </p>
      )}
    </div>
  );
}
export default SettingsApplication;
