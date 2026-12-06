import { useEffect, useRef } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import useCanManageApp from '../../functions/useCanManageApp';
import { settingsTopics } from '../lib/settingsTopics';
import NewRoutes from '../routes';

/** Second navigation row with the topics this account may open; one topic needs no row. */
export default function SettingsNav() {
  const canManageApp = useCanManageApp();
  const { pathname } = useLocation();
  const row = useRef<HTMLElement>(null);
  // On narrow screens the row scrolls sideways; keep the active topic visible.
  useEffect(() => {
    row.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [pathname]);
  const topics = settingsTopics.filter(topic => canManageApp || !topic.manage);
  if (topics.length < 2) return null;
  return (
    <nav ref={row} aria-label="Settings" className="sticky top-0 z-20 border-b bg-background">
      <div className="mx-auto flex max-w-screen-2xl gap-1 overflow-x-auto px-4">
        {topics.map(({ slug, label }) => (
          <NavLink
            key={slug}
            to={NewRoutes.SettingsTopic(slug)}
            end
            className={({ isActive }) =>
              `border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${isActive ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`
            }
          >
            {label}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}
