import APIClient from '../../functions/APIClient';

const queueStartFilesystemRescan = async (ignore_error: boolean) => {
  return APIClient('/api/appsettings/rescan-filesystem/', {
    method: 'POST',
    body: { ignore_error },
  });
};
export default queueStartFilesystemRescan;
