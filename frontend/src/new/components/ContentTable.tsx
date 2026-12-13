import { useState, type ReactNode } from 'react';
import { ArrowUp, ArrowDown, ArrowUpDown, ChevronUp, ChevronDown } from 'lucide-react';
import { Button } from '../ui/button';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from '../ui/table';
import { CollectionImage } from './Collection';
type SortValue = string | number | undefined;
export type Column = [heading: string, primary: ReactNode, secondary: string, value: SortValue];
export type Row = {
  id: string;
  title: string;
  subtitle: ReactNode;
  link?: ReactNode;
  selection?: ReactNode;
  extra?: ReactNode;
  image: ReactNode;
  badge?: ReactNode;
  columns: Column[];
  actions?: ReactNode;
  actionOrder?: number;
};

function columnVisibility(index: number) {
  return index < 2 ? 'hidden md:table-cell' : 'hidden lg:table-cell';
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function ContentTable({
  kind,
  rows,
  actionLabel,
  activeSort,
}: {
  kind: string;
  rows: Row[];
  actionLabel?: string;
  activeSort?: { index: number; desc: boolean };
}) {
  const [sort, setSort] = useState<{ index: number; desc: boolean }>();
  if (!rows.length) return null;
  const headings = [kind, ...rows[0].columns.map(c => c[0])];
  if (actionLabel) headings.push('Actions');
  const last = actionLabel ? headings.length - 1 : -1;
  function value(row: Row, index: number) {
    return index === 0 ? row.title : index === last ? row.actionOrder : row.columns[index - 1][3];
  }
  const ordered = sort
    ? [...rows].sort((a, b) => {
        const x = value(a, sort.index),
          y = value(b, sort.index);
        if (x === undefined || y === undefined)
          return Number(x === undefined) - Number(y === undefined);
        const delta =
          typeof x === 'number' && typeof y === 'number'
            ? x - y
            : collator.compare(String(x), String(y));
        return sort.desc ? -delta : delta;
      })
    : rows;
  return (
    <div className="overflow-clip rounded-xl border">
      <Table className="table-fixed" aria-label={kind + ' table'}>
        <TableHeader className="bg-muted/60">
          <TableRow>
            {headings.map((label, index) => {
              const current = sort ?? activeSort;
              const active = current?.index === index;
              const Icon = active ? (current.desc ? ArrowDown : ArrowUp) : ArrowUpDown;
              const field = index === last ? actionLabel : label;
              return (
                <TableHead
                  key={label}
                  scope="col"
                  aria-sort={active ? (current.desc ? 'descending' : 'ascending') : undefined}
                  className={
                    index === 0
                      ? undefined
                      : index === last
                        ? 'w-32 pointer-coarse:w-36 lg:w-24 lg:pointer-coarse:w-28'
                        : 'w-36 xl:w-40 ' + columnVisibility(index - 1)
                  }
                >
                  <button
                    type="button"
                    className={
                      'flex h-10 w-full cursor-pointer items-center gap-1 rounded-sm hover:text-primary focus-visible:ring-2 focus-visible:ring-inset ' +
                      (index === last ? 'justify-end' : '')
                    }
                    title={'Sort by ' + field}
                    onClick={() => setSort({ index, desc: active && !current.desc })}
                  >
                    {label}
                    {index === last && <span className="sr-only"> by {field}</span>}
                    <Icon
                      aria-hidden="true"
                      className={
                        active ? 'size-3.5 text-primary' : 'size-3.5 text-muted-foreground'
                      }
                    />
                  </button>
                </TableHead>
              );
            })}
            {!actionLabel && (
              <TableHead className="w-14 lg:hidden">
                <span className="sr-only">Details</span>
              </TableHead>
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {ordered.map(row => (
            <ContentRow key={row.id} kind={kind} row={row} showActions={!!actionLabel} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

function ContentRow({ kind, row, showActions }: { kind: string; row: Row; showActions: boolean }) {
  const { title, subtitle, image, badge, columns, actions } = row;
  const [open, setOpen] = useState(false);
  return (
    <>
      <TableRow>
        <TableCell>
          <div className="flex items-center gap-2 sm:gap-3">
            {row.selection}
            <div className={showActions ? 'hidden shrink-0 min-[480px]:block' : 'shrink-0'}>
              {typeof image === 'string' ? (
                <CollectionImage src={image} compact avatar={kind === 'Channel'} />
              ) : (
                image
              )}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate font-semibold" title={title}>
                  {row.link ?? title}
                </span>
                {badge}
              </div>
              <div
                className="truncate text-xs text-muted-foreground"
                title={typeof subtitle === 'string' ? subtitle : undefined}
              >
                {subtitle}
              </div>
              {row.extra}
            </div>
          </div>
        </TableCell>
        {columns.map(([label, primary, secondary], index) => (
          <TableCell key={label} className={`tabular-nums ${columnVisibility(index)}`}>
            <div className="truncate" title={typeof primary === 'string' ? primary : undefined}>
              {primary}
            </div>
            <div className="truncate text-xs text-muted-foreground" title={secondary}>
              {secondary}
            </div>
          </TableCell>
        ))}
        <TableCell className={showActions ? undefined : 'w-14 lg:hidden'}>
          <div role="group" aria-label={title} className="flex items-center justify-end gap-1">
            {actions}
            <span className="flex lg:hidden">
              <Button
                type="button"
                variant="secondary"
                size="icon-sm"
                className="pointer-coarse:size-10"
                aria-label={kind + ' details'}
                aria-expanded={open}
                onClick={() => setOpen(!open)}
              >
                {open ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
              </Button>
            </span>
          </div>
        </TableCell>
      </TableRow>
      {open && (
        <TableRow className="bg-muted/30 lg:hidden">
          <TableCell colSpan={columns.length + 2}>
            <dl className="grid grid-cols-2 gap-3 p-1 text-xs whitespace-normal tabular-nums sm:grid-cols-4 md:grid-cols-2">
              {columns.map(([label, primary, secondary], index) => (
                <div key={label} className={index < 2 ? 'md:hidden' : undefined}>
                  <dt className="mb-1 font-semibold">{label}</dt>
                  <dd>{primary}</dd>
                  <dd className="text-muted-foreground">{secondary}</dd>
                </div>
              ))}
            </dl>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}
