import { Release } from './types.js'

/** List published public GHCR image tags, keeping only the requested variant. */
export async function fetchGhcrReleases(
  repo: string,
  suffix: string,
  major: string
): Promise<Release[]> {
  if (!/^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+$/.test(repo)) {
    throw new Error('Invalid GHCR repository')
  }
  if (major && !/^\d+$/.test(major)) {
    throw new Error('version_major must be numeric')
  }
  const params = new URLSearchParams({
    service: 'ghcr.io',
    scope: `repository:${repo}:pull`
  })
  const auth = await fetch(`https://ghcr.io/token?${params}`)
  if (!auth.ok) throw new Error(`GHCR token request failed: ${auth.status}`)
  const { token } = (await auth.json()) as { token: string }
  if (!token) throw new Error('GHCR returned no token')
  let url = `https://ghcr.io/v2/${repo}/tags/list?n=1000`
  const seen = new Set<string>()
  const releases: Release[] = []
  while (url) {
    if (seen.has(url) || seen.size >= 100) {
      throw new Error('GHCR pagination loop or page limit exceeded')
    }
    seen.add(url)
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` }
    })
    if (!response.ok)
      throw new Error(`GHCR tags request failed: ${response.status}`)
    const data = (await response.json()) as { tags?: string[] | null }
    for (const tag of data.tags || []) {
      if (!tag.endsWith(suffix)) continue
      const version = suffix ? tag.slice(0, -suffix.length) : tag
      if (!/^\d+\.\d+(?:\.\d+)?$/.test(version)) continue
      if (major && version.split('.')[0] !== major) continue
      releases.push({
        tag_name: version,
        html_url: `https://github.com/${repo.split('/')[0]}/packages/container/${repo.split('/').slice(1).join('%2F')}`,
        published_at: ''
      })
    }
    const next = response.headers
      .get('link')
      ?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)
    url = next ? new URL(next[1], url).toString() : ''
    if (url && new URL(url).origin !== 'https://ghcr.io') {
      throw new Error('Unexpected GHCR pagination host')
    }
  }
  if (!releases.length)
    throw new Error('No GHCR tags match the configured variant')
  return releases
}
