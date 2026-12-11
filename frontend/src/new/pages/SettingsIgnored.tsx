import { useState } from 'react';
import { IgnoredVideos } from '../components/IgnoredVideos';

/** The ignored videos of every channel, also of channels that are not indexed and so have no page. */
export default function SettingsIgnored() {
  const [revision, setRevision] = useState(0);
  return <IgnoredVideos revision={revision} refresh={() => setRevision(value => value + 1)} />;
}
