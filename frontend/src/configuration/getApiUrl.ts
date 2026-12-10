const PROD_API_URL = window.location.origin;
// dev:test sets VITE_API_URL to '' so requests stay same-origin and go through the Vite proxy; the player
// resolves media against this base and needs a full origin, not an empty string.
const DEV_API_URL = (import.meta.env.VITE_API_URL ?? 'http://localhost:8000') || PROD_API_URL;

const getApiUrl = () => {
  let url = PROD_API_URL;

  if (import.meta.env.DEV) {
    url = DEV_API_URL;
  }

  return url;
};

export default getApiUrl;
