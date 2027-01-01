import { AccountSettings } from '../components/AccountSettings';
import { ConnectedBrowsers } from '../components/ConnectedBrowsers';
import { InterfaceSettings, PlaybackSettings } from '../components/InterfaceSettings';

export default function SettingsGeneral() {
  return (
    <div className="max-w-2xl space-y-5">
      <InterfaceSettings />
      <PlaybackSettings />
      <AccountSettings />
      <ConnectedBrowsers />
    </div>
  );
}
