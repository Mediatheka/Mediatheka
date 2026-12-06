// dev:test sets VITE_API_URL to '' so requests stay same-origin and go through the Vite proxy.
const DEV_API_URL = import.meta.env.VITE_API_URL ?? 'http://localhost:8000';
const PROD_API_URL = window.location.origin;

const getApiUrl = () => {
  let url = PROD_API_URL;

  if (import.meta.env.DEV) {
    url = DEV_API_URL;
  }

  return url;
};

export default getApiUrl;
