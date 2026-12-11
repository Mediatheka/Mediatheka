import { useEffect, useRef, useState } from 'react';
import { lookUp, type Proposal } from './audiobooks';
import { useRowSave } from './settingsRow';

/**
 * Links and what YouTube said about them. A result belongs to the links it was asked for: once they change (also
 * while the lookup still runs) it is gone, and a late answer for older links is dropped, errors included.
 */
export function useLookup(
  label: string,
  check?: (proposal: Proposal) => void,
  /** Links to start with, looked up right away (the extension's "Add audiobook"). */
  initial = '',
) {
  const [links, setLinksState] = useState(initial);
  const [result, setResult] = useState<{ links: string; proposal: Proposal; version: number }>();
  const latest = useRef(initial);
  const row = useRowSave(label);
  const setLinks = (value: string) => {
    latest.current = value;
    setLinksState(value);
    setResult(undefined);
    row.clear();
  };
  const look = () => {
    const asked = links;
    latest.current = asked;
    return row.run(async () => {
      let proposal: Proposal;
      try {
        proposal = await lookUp(asked);
        check?.(proposal);
      } catch (caught) {
        if (latest.current === asked) throw caught;
        return;
      }
      if (latest.current === asked)
        setResult(previous => ({ links: asked, proposal, version: (previous?.version ?? 0) + 1 }));
    });
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !initial.trim()) return;
    started.current = true;
    void look();
    // Only the links the sheet opened with are looked up by themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const current = result && result.links === links ? result : undefined;
  return {
    links,
    setLinks,
    look,
    proposal: current?.proposal,
    version: current?.version ?? 0,
    row,
  };
}
