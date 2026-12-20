import { AccountSettings } from '../components/AccountSettings';
import useCanManageApp from '../../functions/useCanManageApp';
import { InterfaceSettings, PlaybackSettings } from '../components/InterfaceSettings';
import SettingsInfo from './SettingsInfo';

export default function SettingsGeneral() {
  const canManage = useCanManageApp();
  return (
    <>
      <div className="max-w-2xl space-y-5">
        <InterfaceSettings />
        <PlaybackSettings />
        <AccountSettings />
      </div>
      {!canManage && <SettingsInfo />}
    </>
  );
}
