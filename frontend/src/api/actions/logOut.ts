import APIClient from '../../functions/APIClient';

const logOut = async () => {
  return APIClient<{ logout_url?: string }>('/api/user/logout/', {
    method: 'POST',
  });
};

export default logOut;
