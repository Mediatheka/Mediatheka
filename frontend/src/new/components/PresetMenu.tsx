import { ChevronDownIcon, type LucideIcon } from 'lucide-react';
import { MENU_CHOICES, type PresetChoice } from '../lib/channelPresets';
import { Button } from '../ui/button';
import { useCoarsePointer } from '../lib/buttonSize';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';

// Radix provides the menu keyboard model: Enter/Space/ArrowDown open, arrows move, Escape closes.
export function PresetMenu({
  label,
  icon: Icon,
  ariaLabel,
  disabled,
  onSelect,
  compact = false,
  className,
  admin = false,
}: {
  label: string;
  icon: LucideIcon;
  ariaLabel: string;
  disabled?: boolean;
  onSelect: (choice: PresetChoice) => void;
  /** Marks the trigger as an administrator-only action, which uses the secondary look. */
  compact?: boolean;
  className?: string;
  admin?: boolean;
}) {
  const iconSize = useCoarsePointer() ? 'icon-lg' : 'icon-sm';
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant={admin ? 'secondary' : 'default'}
          className={className}
          size={compact ? iconSize : 'default'}
          title={compact ? label : undefined}
          disabled={disabled}
          aria-label={ariaLabel}
        >
          <Icon aria-hidden="true" />
          {!compact && (
            <>
              {label}
              <ChevronDownIcon aria-hidden="true" />
            </>
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Channel Preset</DropdownMenuLabel>
        {MENU_CHOICES.map(({ label: text, choice }) => (
          <DropdownMenuItem key={choice.preset} onSelect={() => onSelect(choice)}>
            {text}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
