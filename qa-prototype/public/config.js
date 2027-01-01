// The address of the API for each address of the page. Any other address, such
// as the local start, has the API at the same address as the page ('').
// The API must allow the address of the page, and public/_headers must name
// the address of the API: see README.md.
const APIS = {
  'terrastories-staging.luandro.workers.dev':
    'https://terrastories-staging-api.luandro.workers.dev',
};

export const API = APIS[globalThis.location?.hostname] ?? '';
