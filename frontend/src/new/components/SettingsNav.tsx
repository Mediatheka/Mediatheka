import { useEffect, useRef } from 'react';
import { Link, useLocation, useMatch } from 'react-router-dom';
import useCanManageApp from '../../functions/useCanManageApp';
import { ignoredSettingsPath, settingsTopics } from '../lib/settingsTopics';
import NewRoutes from '../routes';

/** Second navigation row with the topics this account may open; one topic needs no row. */
export default function SettingsNav() {
  const canManageApp = useCanManageApp();
  const ignored = useMatch(ignoredSettingsPath);
  const topics = settingsTopics.filter(topic => canManageApp || !topic.manage);
  if (topics.length < 2) return null;
  return (
    <SectionNav
      label="Settings"
      parent={ignored ? NewRoutes.SettingsTopic('filters') : undefined}
      links={topics.map(({ slug, label }) => ({ label, href: NewRoutes.SettingsTopic(slug) }))}
    />
  );
}

export function SectionNav({
  label,
  links,
  parent,
  detail = false,
}: {
  parent?: string;
  detail?: boolean;
  label: string;
  links: { label: string; href: string }[];
}) {
  const { pathname } = useLocation();
  const row = useRef<HTMLElement>(null);
  // On narrow screens the row scrolls sideways; keep the active topic visible.
  useEffect(() => {
    row.current
      ?.querySelector('[aria-current]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [pathname, parent]);
  return (
    <nav ref={row} aria-label={label} className="sticky top-0 z-20 border-b bg-background">
      <div className="mx-auto flex max-w-screen-2xl gap-1 overflow-x-auto px-2 sm:px-4">
        {links.map(({ href, label }) => {
          const exact = pathname.replace(/\/?$/, '/') === href;
          const isActive = exact || parent === href;
          return (
            <Link
              key={href}
              to={href}
              aria-current={isActive ? (detail || !exact ? 'true' : 'page') : undefined}
              className={`border-b-2 px-2 py-2 sm:px-3 text-sm font-medium whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${isActive ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'}`}
            >
              {label}
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
