import APIClient from '../../functions/APIClient';

const queueManualImport = async (ignore_error: boolean) => {
  return APIClient('/api/appsettings/manual-import/', {
    method: 'POST',
    body: { ignore_error },
  });
};
export default queueManualImport;
