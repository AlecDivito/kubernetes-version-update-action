import { jest } from '@jest/globals'
import { fetchGhcrReleases } from '../src/ghcr.js'

describe('GHCR releases', () => {
  afterEach(() => jest.restoreAllMocks())

  it('follows pagination and selects only numeric tags for the chosen variant and major', async () => {
    const responses = [
      new Response(JSON.stringify({ token: 'test-token' }), { status: 200 }),
      new Response(
        JSON.stringify({
          tags: [
            '18.7-system-trixie',
            '19.1-system-trixie',
            '18.8-minimal-trixie'
          ]
        }),
        {
          status: 200,
          headers: {
            link: '</v2/cloudnative-pg/postgresql/tags/list?n=1000&last=x>; rel="next"'
          }
        }
      ),
      new Response(
        JSON.stringify({
          tags: ['18.10-system-trixie', '18.10-20261203-system-trixie']
        }),
        { status: 200 }
      )
    ]
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => responses.shift()!)
    const result = await fetchGhcrReleases(
      'cloudnative-pg/postgresql',
      '-system-trixie',
      '18'
    )
    expect(result.map((r) => r.tag_name)).toEqual(['18.7', '18.10'])
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('rejects cross-origin pagination before sending a token', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: 'test-token' }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ tags: [] }), {
          headers: { link: '<https://example.com/tags>; rel="next"' }
        })
      )
    await expect(
      fetchGhcrReleases('cloudnative-pg/postgresql', '-system-trixie', '18')
    ).rejects.toThrow('Unexpected GHCR pagination host')
  })
})
