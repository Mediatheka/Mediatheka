import { Search } from 'lucide-react';
import { scopeLabel, useCollectionSearch, type SearchScope } from '../lib/collectionSearch';
import { Button } from '../ui/button';

export function CollectionSearch({ scope }: { scope: SearchScope }) {
  const label = scopeLabel(scope);
  return (
    <Button
      type="button"
      size="icon"
      variant="secondary"
      className="pointer-coarse:size-11"
      data-collection-search=""
      aria-haspopup="dialog"
      aria-label={label}
      title={label}
      onClick={event => useCollectionSearch.setState({ scope, trigger: event.currentTarget })}
    >
      <Search aria-hidden="true" />
    </Button>
  );
}
