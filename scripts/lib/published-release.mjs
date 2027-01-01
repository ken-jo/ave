const VERSION_TAG = /^v\d+\.\d+\.\d+$/u;

/**
 * The newest published release of the repository, as GitHub names it: no draft and no pre-release.
 * The site lists nothing newer. Without an answer the build ends, so the live site stays as it is.
 */
export async function publishedRelease({ repository, token, fetch = globalThis.fetch }) {
  const url = `https://api.github.com/repos/${repository}/releases/latest`;
  const stop = (why, cause) => new Error(`The newest published release could not be read from ${url}: ${why}. The site is not built, because it would announce a release that may not exist.`, { cause });
  let response;
  try {
    response = await fetch(url, {
      headers: { accept: "application/vnd.github+json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw stop(error.message, error);
  }
  if (!response.ok) throw stop(`HTTP ${response.status}`);
  let release;
  try {
    release = await response.json();
  } catch (error) {
    throw stop("the answer is not JSON", error);
  }
  if (!VERSION_TAG.test(release?.tag_name ?? "") || release.draft !== false || release.prerelease !== false) throw stop("the answer names no published version");
  return release.tag_name;
}
