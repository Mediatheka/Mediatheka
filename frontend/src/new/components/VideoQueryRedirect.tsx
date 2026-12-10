import { Navigate, useSearchParams } from 'react-router-dom';
import Routes from '../routes';

/**
 * Lists used to open a video in an inline player through ?videoId= (and an optional ?t=). Videos now always open
 * on their own page; this keeps old links and bookmarks working.
 */
export default function VideoQueryRedirect() {
  const [params] = useSearchParams();
  const videoId = params.get('videoId');
  if (!videoId) return null;
  const t = params.get('t');
  return <Navigate to={Routes.Video(videoId) + (t ? `?t=${encodeURIComponent(t)}` : '')} replace />;
}
