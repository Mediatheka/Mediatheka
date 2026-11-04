import APIClient from '../../functions/APIClient';

const updateChannelFollow = async (channelId: string, follow: boolean) => {
  return APIClient(`/api/channel/${channelId}/follow/`, {
    method: follow ? 'POST' : 'DELETE',
  });
};

export default updateChannelFollow;
