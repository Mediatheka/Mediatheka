import { ContentHeading } from '../components/ContentHeading';
import { Empty } from '../components/Empty';

export default function Podcasts() {
  return (
    <div className="space-y-4">
      <title>Mediatheka | Podcasts</title>
      <ContentHeading title="Podcasts" />
      <Empty>Podcasts are not available yet.</Empty>
    </div>
  );
}
