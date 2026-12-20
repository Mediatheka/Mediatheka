import { useState } from 'react';
import type { VideoType } from '../../pages/Home';
import CollectionFooter from '../components/CollectionFooter';
import CollectionToolbar from '../components/CollectionToolbar';
import { ContentHeading } from '../components/ContentHeading';
import { VideoCollection } from '../components/VideoCollection';
import { videoSorts } from '../lib/pageSort';
import { useCollection } from '../lib/useCollection';
import { usePagedList } from '../lib/usePagedList';
import { loadVideos } from '../lib/videoList';

export default function Films() {
  const [revision, setRevision] = useState(0);
  const collection = useCollection(videoSorts, { kind: 'videos', types: [], sources: true });
  const { source, terms, by, order, status } = collection.state;
  const list = usePagedList<VideoType>({
    full: true,
    query: collection.key,
    revision: String(revision),
    failure: 'Could not load films',
    load: page =>
      source === 'none' || status === 'none'
        ? Promise.resolve({ items: [] })
        : loadVideos({ page, kind: 'film', q: terms, sort: by, order, source, status }),
  });
  return (
    <main className="space-y-4">
      <title>Mediatheka | Films</title>
      <ContentHeading title="Films" count={list.total} />
      {list.invalidPage && <p role="alert">Invalid page. Showing the first page.</p>}
      <VideoCollection
        toolbar={<CollectionToolbar collection={collection} searchLabel="Search Films" />}
        videos={list.items}
        view={collection.view}
        sort={{ by, order }}
        loading={list.loading}
        refresh={() => setRevision(n => n + 1)}
        empty={list.error ? null : <p>No films found.</p>}
      />
      <CollectionFooter list={list} noun={['film', 'films']} />
    </main>
  );
}
