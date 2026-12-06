export function isolatedDatabase(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Use a fresh loopback database named gard_e2e_<suffix>.');
  }
  if (
    !['postgresql:', 'postgres:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !/^\/gard_e2e_[a-z0-9_]+$/.test(url.pathname) ||
    url.search ||
    url.hash
  ) {
    throw new Error('Use a fresh loopback database named gard_e2e_<suffix>.');
  }
  return url.href;
}
