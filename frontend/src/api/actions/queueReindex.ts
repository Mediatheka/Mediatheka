import APIClient from '../../functions/APIClient';

type ReindexType = 'channel' | 'playlist';

const queueReindex = async (id: string[], type: ReindexType) =>
  APIClient('/api/refresh/', {
    method: 'POST',
    body: { [type]: id },
  });

export default queueReindex;
