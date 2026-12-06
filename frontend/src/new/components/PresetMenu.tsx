import { ChevronDownIcon } from 'lucide-react';
import { MENU_CHOICES, type PresetChoice } from '../lib/channelPresets';
import { Button } from '../ui/button';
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
  ariaLabel,
  disabled,
  onSelect,
  className,
}: {
  label: string;
  ariaLabel: string;
  disabled?: boolean;
  onSelect: (choice: PresetChoice) => void;
  className?: string;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          size="sm"
          className={`min-h-10 ${className ?? ''}`}
          disabled={disabled}
          aria-label={ariaLabel}
        >
          {label}
          <ChevronDownIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>Channel preset</DropdownMenuLabel>
        {MENU_CHOICES.map(({ label: text, choice }) => (
          <DropdownMenuItem key={choice.preset} onSelect={() => onSelect(choice)}>
            {text}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
