export function SearchHelp() {
  return (
    <div className="space-y-3 text-sm text-muted-foreground [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:text-xs [&_code]:whitespace-nowrap [&_code]:text-foreground">
      <p className="leading-6">
        Filter by <code>type:video</code>, <code>type:short</code> or <code>type:audiobook</code>.
        Start with <code>channel:</code>, <code>playlist:</code> or <code>full:</code> to search
        channels, playlists or subtitles.
      </p>
      <dl className="grid gap-x-4 gap-y-2 sm:grid-cols-[auto_1fr] sm:items-baseline">
        <dt>
          <code>+linux -windows</code>
        </dt>
        <dd>Require Linux and exclude Windows.</dd>
        <dt>
          <code>"home server"</code>
        </dt>
        <dd>Match the whole phrase in order.</dd>
        <dt>
          <code>linux OR bsd</code>
        </dt>
        <dd>Match either term.</dd>
      </dl>
    </div>
  );
}
