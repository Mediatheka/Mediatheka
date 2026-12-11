import { Video } from 'lucide-react';
import { Link } from 'react-router-dom';
import NewRoutes from '../routes';
import { Button } from '../ui/button';

export default function NotFound() {
  return (
    <section className="space-y-4" aria-labelledby="not-found-title">
      <title>YouTube Archivar | Not found</title>
      <h1 id="not-found-title" className="text-2xl font-semibold">
        Page not found
      </h1>
      <p>This address does not match a YouTube Archivar page.</p>
      <Button variant="secondary" asChild>
        <Link to={NewRoutes.Videos}>
          <Video aria-hidden="true" />
          Videos
        </Link>
      </Button>
    </section>
  );
}
