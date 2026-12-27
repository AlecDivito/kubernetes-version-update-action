import { jest } from '@jest/globals'
import fs from 'fs'

// Mocks
const mockCore = {
  getInput: jest.fn(),
  setFailed: jest.fn(),
  info: jest.fn(),
  debug: jest.fn()
}

const mockExec = {
  exec: jest.fn()
}

const mockGithub = {
  getOctokit: jest.fn().mockReturnValue({
    rest: {
      repos: {
        listReleases: jest.fn(),
        getReleaseByTag: jest.fn()
      },
      pulls: {
        create: jest.fn().mockReturnValue({ data: { number: 123 } }),
        update: jest.fn(),
        list: jest.fn().mockReturnValue({ data: [] })
      },
      issues: {
        getLabel: jest.fn(),
        createLabel: jest.fn(),
        addLabels: jest.fn()
      }
    }
  }),
  context: {
    repo: {
      owner: 'test-owner',
      repo: 'test-repo'
    }
  }
}

// Mock for the https module used by DockerHubService.
import { EventEmitter } from 'events'
const mockHttpsGet = jest.fn()
const mockHttps = { get: (...args: unknown[]) => mockHttpsGet(...args) }

const mockOpenAICreate = jest.fn()
const mockOpenAI = jest.fn().mockImplementation(() => ({
  chat: {
    completions: {
      create: mockOpenAICreate
    }
  }
}))

// Setup ESM Mocks
jest.unstable_mockModule('@actions/core', () => mockCore)
jest.unstable_mockModule('@actions/exec', () => mockExec)
jest.unstable_mockModule('@actions/github', () => mockGithub)
jest.unstable_mockModule('openai', () => ({ OpenAI: mockOpenAI }))
jest.unstable_mockModule('https', () => ({ default: mockHttps, ...mockHttps }))

// Import run after mocks are set
const { run } = await import('../src/main.js')

describe('End-to-End Version Update Action', () => {
  const testManifestPath = 'test-manifest.yaml'

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.GITHUB_REPOSITORY = 'test-owner/test-repo'

    // Default Inputs
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      switch (name) {
        case 'repo':
          return 'owner/repo-app'
        case 'type':
          return 'kubernetes'
        case 'source':
          return 'github'
        case 'targets':
          return JSON.stringify([
            {
              file: testManifestPath,
              path: 'spec.template.spec.containers.0.image'
            }
          ])
        case 'github_token':
          return 'fake-token'
        case 'dry_run':
          return 'false'
        case 'openai_api_key':
          return 'fake-key'
        case 'openai_max_note_length':
          return '15000'
        case 'openai_model':
          return 'gpt-4'
        case 'openai_base_url':
          return 'https://api.openai.com/v1'
        case 'git_user_name':
          return 'github-actions[bot]'
        case 'git_user_email':
          return 'github-actions[bot]@users.noreply.github.com'
        case 'config_file':
          return 'versions-config.yaml'
        default:
          return ''
      }
    })

    // Create a dummy manifest
    fs.writeFileSync(
      testManifestPath,
      'spec:\n  template:\n    spec:\n      containers:\n      - image: myrepo/app:1.0.0'
    )
  })

  afterEach(() => {
    if (fs.existsSync(testManifestPath)) {
      fs.unlinkSync(testManifestPath)
    }
  })

  it('updates a version and both release-asset digests together', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'targets')
        return JSON.stringify([
          { file: testManifestPath, path: 'data.VERSION' },
          {
            file: testManifestPath,
            path: 'data.AMD',
            releaseAsset: 'amd.tar.gz'
          },
          {
            file: testManifestPath,
            path: 'data.ARM',
            releaseAsset: 'arm.tar.gz'
          }
        ])
      if (name === 'openai_api_key') return ''
      return originalInput(name)
    })
    fs.writeFileSync(
      testManifestPath,
      `data:\n  VERSION: '1.0.0'\n  AMD: '${'a'.repeat(64)}'\n  ARM: '${'b'.repeat(64)}'\n`
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    octokit.rest.repos.listReleases.mockResolvedValue({
      data: [
        { tag_name: 'v2.0.0', published_at: '2026-01-01' },
        { tag_name: 'v1.0.0', published_at: '2025-01-01' }
      ]
    })
    octokit.rest.repos.getReleaseByTag.mockResolvedValue({
      data: {
        assets: [
          { name: 'amd.tar.gz', digest: `sha256:${'c'.repeat(64)}` },
          { name: 'arm.tar.gz', digest: `sha256:${'d'.repeat(64)}` }
        ]
      }
    })
    await run()
    const updated = fs.readFileSync(testManifestPath, 'utf8')
    expect(updated).toContain("VERSION: '2.0.0'")
    expect(updated).toContain('c'.repeat(64))
    expect(updated).toContain('d'.repeat(64))
    expect(mockCore.setFailed).not.toHaveBeenCalled()
  })

  it('does not modify a version when an asset digest is missing', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'targets')
        return JSON.stringify([
          { file: testManifestPath, path: 'data.VERSION' },
          {
            file: testManifestPath,
            path: 'data.AMD',
            releaseAsset: 'amd.tar.gz'
          }
        ])
      return originalInput(name)
    })
    const original = `data:\n  VERSION: '1.0.0'\n  AMD: '${'a'.repeat(64)}'\n`
    fs.writeFileSync(testManifestPath, original)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    octokit.rest.repos.listReleases.mockResolvedValue({
      data: [
        { tag_name: 'v2.0.0', published_at: '2026-01-01' },
        { tag_name: 'v1.0.0', published_at: '2025-01-01' }
      ]
    })
    octokit.rest.repos.getReleaseByTag.mockResolvedValue({
      data: { assets: [] }
    })
    await run()
    expect(fs.readFileSync(testManifestPath, 'utf8')).toBe(original)
    expect(mockCore.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('Missing or invalid SHA-256')
    )
  })

  it('preserves an image variant while selecting stable GitHub releases', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) =>
      name === 'image_tag_suffix' ? '-alpine' : originalInput(name)
    )
    fs.writeFileSync(
      testManifestPath,
      'spec:\n  template:\n    spec:\n      containers:\n      - image: ghcr.io/regclient/regctl:v0.11.6-alpine'
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    octokit.rest.repos.listReleases.mockResolvedValue({
      data: [
        {
          tag_name: 'v0.12.0-rc.1',
          html_url: 'http://example.com/rc',
          published_at: '2024-01-01'
        },
        {
          tag_name: 'v0.11.7',
          html_url: 'http://example.com/stable',
          published_at: '2024-01-01'
        },
        {
          tag_name: 'v0.11.6',
          html_url: 'http://example.com/old',
          published_at: '2023-01-01'
        }
      ]
    })
    await run()
    expect(fs.readFileSync(testManifestPath, 'utf8')).toContain(
      'ghcr.io/regclient/regctl:v0.11.7-alpine'
    )
  })

  it('updates multiple images while preserving each target variant', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'targets')
        return JSON.stringify([
          {
            file: testManifestPath,
            path: 'spec.template.spec.containers.0.image',
            imageTagSuffix: '-alpine'
          },
          {
            file: testManifestPath,
            path: 'spec.template.spec.containers.1.image',
            imageTagSuffix: '-slim'
          }
        ])
      if (name === 'openai_api_key') return ''
      return originalInput(name)
    })
    fs.writeFileSync(
      testManifestPath,
      'spec:\n  template:\n    spec:\n      containers:\n      - image: python:3.13-alpine\n      - image: python:3.10-slim\n'
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    octokit.rest.repos.listReleases.mockResolvedValue({
      data: [
        {
          tag_name: '3.15.2',
          html_url: 'http://example.com/new',
          published_at: '2026-01-01'
        },
        {
          tag_name: '3.13',
          html_url: 'http://example.com/old',
          published_at: '2025-01-01'
        }
      ]
    })
    await run()
    expect(mockCore.setFailed).not.toHaveBeenCalled()
    const updated = fs.readFileSync(testManifestPath, 'utf8')
    expect(updated).toContain('python:3.15.2-alpine')
    expect(updated).toContain('python:3.15.2-slim')
  })

  it('updates a GHCR image using its published variant and major', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'source') return 'ghcr'
      if (name === 'repo') return 'cloudnative-pg/postgresql'
      if (name === 'image_tag_suffix') return '-system-trixie'
      if (name === 'version_major') return '18'
      if (name === 'openai_api_key') return ''
      return originalInput(name)
    })
    fs.writeFileSync(
      testManifestPath,
      'spec:\n  template:\n    spec:\n      containers:\n      - image: ghcr.io/cloudnative-pg/postgresql:18.7-system-trixie'
    )
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: 'test-token' }))
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tags: [
              '18.8-system-trixie',
              '19.0-system-trixie',
              '18.9-minimal-trixie'
            ]
          })
        )
      )
    try {
      await run()
      expect(mockCore.setFailed).not.toHaveBeenCalled()
      expect(fs.readFileSync(testManifestPath, 'utf8')).toContain(
        'ghcr.io/cloudnative-pg/postgresql:18.8-system-trixie'
      )
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('updates both pinned Squid images with the new four-part tag and digest', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'source') return 'ghcr'
      if (name === 'repo') return 'cybozu/squid'
      if (name === 'openai_api_key') return ''
      if (name === 'targets')
        return JSON.stringify([
          {
            file: testManifestPath,
            path: 'spec.template.spec.initContainers.0.image'
          },
          {
            file: testManifestPath,
            path: 'spec.template.spec.containers.0.image'
          }
        ])
      return originalInput(name)
    })
    const oldDigest = 'a'.repeat(64)
    const newDigest = 'b'.repeat(64)
    fs.writeFileSync(
      testManifestPath,
      `spec:\n  template:\n    spec:\n      initContainers:\n        - name: init\n          image: ghcr.io/cybozu/squid:7.6.0.1@sha256:${oldDigest}\n      containers:\n        - name: squid\n          image: ghcr.io/cybozu/squid:7.6.0.1@sha256:${oldDigest}\n`
    )
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: 'test-token' }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ tags: ['7.6.0.1', '7.6.0.2'] }))
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ token: 'test-token' }))
      )
      .mockResolvedValueOnce(
        new Response(null, {
          headers: { 'docker-content-digest': `sha256:${newDigest}` }
        })
      )
    try {
      await run()
      expect(mockCore.setFailed).not.toHaveBeenCalled()
      const updated = fs.readFileSync(testManifestPath, 'utf8')
      expect(
        updated.match(new RegExp(`7.6.0.2@sha256:${newDigest}`, 'g'))
      ).toHaveLength(2)
      expect(updated).not.toContain(oldDigest)
    } finally {
      fetchMock.mockRestore()
    }
  })

  it('successfully updates a version and creates a PR', async () => {
    // Mock GitHub Releases
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(octokit.rest.repos.listReleases as any).mockResolvedValue({
      data: [
        {
          tag_name: 'v1.1.0',
          html_url: 'http://example.com/1.1.0',
          published_at: '2023-01-01T00:00:00Z'
        },
        {
          tag_name: 'v1.0.0',
          html_url: 'http://example.com/1.0.0',
          published_at: '2022-01-01T00:00:00Z'
        }
      ]
    })

    // Mock OpenAI
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const openai = mockOpenAI() as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(openai.chat.completions.create as any).mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              summary: 'Minor bug fixes',
              worryFree: true,
              risk: 'Low',
              recommendations: 'No special steps'
            })
          }
        }
      ]
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()

    // Verify File Content
    const updatedContent = fs.readFileSync(testManifestPath, 'utf8')
    expect(updatedContent).toContain('myrepo/app:1.1.0')

    // Verify Git Commands
    expect(mockExec.exec).toHaveBeenCalledWith('git', [
      'config',
      'user.name',
      'github-actions[bot]'
    ])
    expect(mockExec.exec).toHaveBeenCalledWith('git', [
      'config',
      'user.email',
      'github-actions[bot]@users.noreply.github.com'
    ])
    expect(mockExec.exec).toHaveBeenCalledWith('git', [
      'checkout',
      '-B',
      expect.stringContaining('bot-update-repo-app-1.1.0')
    ])
    expect(mockExec.exec).toHaveBeenCalledWith('git', [
      'commit',
      '-m',
      expect.stringContaining('chore: update repo-app from 1.0.0 to 1.1.0')
    ])
    expect(mockExec.exec).toHaveBeenCalledWith('git', [
      'push',
      'origin',
      expect.stringContaining('bot-update-repo-app-1.1.0'),
      '--force'
    ])

    // Verify PR Creation
    expect(octokit.rest.pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'chore: update repo-app from 1.0.0 to 1.1.0',
        body: expect.stringContaining('AI Risk Assessment')
      })
    )

    // Verify Labels
    expect(octokit.rest.issues.getLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Risk: Low' })
    )
    expect(octokit.rest.issues.getLabel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Worry-free' })
    )
    expect(octokit.rest.issues.addLabels).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.arrayContaining(['Risk: Low', 'Worry-free'])
      })
    )
  })

  it('skips update if already at latest version', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(octokit.rest.repos.listReleases as any).mockResolvedValue({
      data: [
        {
          tag_name: 'v1.0.0',
          html_url: 'http://example.com/1.0.0',
          published_at: '2022-01-01T00:00:00Z'
        }
      ]
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()

    expect(octokit.rest.pulls.create).not.toHaveBeenCalled()
    expect(mockCore.info).toHaveBeenCalledWith(
      expect.stringContaining('already up to date')
    )
  })

  it('respects dry_run flag', async () => {
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'dry_run') return 'true'
      if (name === 'repo') return 'owner/repo-app'
      if (name === 'type') return 'kubernetes'
      if (name === 'source') return 'github'
      if (name === 'targets')
        return JSON.stringify([
          {
            file: testManifestPath,
            path: 'spec.template.spec.containers.0.image'
          }
        ])
      if (name === 'github_token') return 'fake-token'
      return ''
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(octokit.rest.repos.listReleases as any).mockResolvedValue({
      data: [
        {
          tag_name: 'v1.1.0',
          html_url: 'http://example.com/1.1.0',
          published_at: '2023-01-01T00:00:00Z'
        }
      ]
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()

    const content = fs.readFileSync(testManifestPath, 'utf8')
    expect(content).toContain('1.0.0')
    expect(mockExec.exec).not.toHaveBeenCalled()
  })

  it('successfully updates a manual version and creates a PR', async () => {
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      switch (name) {
        case 'repo':
          return 'owner/manual-repo'
        case 'type':
          return 'manual'
        case 'version':
          return '1.0.0'
        case 'source':
          return 'github'
        case 'github_token':
          return 'fake-token'
        case 'dry_run':
          return 'false'
        case 'git_user_name':
          return 'github-actions[bot]'
        case 'git_user_email':
          return 'github-actions[bot]@users.noreply.github.com'
        case 'config_file':
          return 'versions-config.yaml'
        default:
          return ''
      }
    })

    const configPath = 'versions-config.yaml'
    fs.writeFileSync(
      configPath,
      'applications:\n  - name: manual-app\n    repo: owner/manual-repo\n    version: 1.0.0'
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(octokit.rest.repos.listReleases as any).mockResolvedValue({
      data: [
        {
          tag_name: 'v1.1.0',
          html_url: 'http://example.com/1.1.0',
          published_at: '2023-01-01T00:00:00Z'
        }
      ]
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()

    const updatedConfig = fs.readFileSync(configPath, 'utf8')
    expect(updatedConfig).toContain('version: 1.1.0')
    if (fs.existsSync(configPath)) fs.unlinkSync(configPath)
  })

  it('updates FROM tags in a Dockerfile and preserves the variant suffix', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'type') return 'dockerfile'
      if (name === 'repo') return 'nginx/nginx-unprivileged'
      if (name === 'openai_api_key') return ''
      if (name === 'targets')
        return JSON.stringify([{ file: testManifestPath, path: '' }])
      return originalInput(name)
    })
    fs.writeFileSync(
      testManifestPath,
      [
        'FROM nginx/nginx-unprivileged:1.31.11-alpine AS base',
        'FROM alpine:3.22',
        'FROM nginx/nginx-unprivileged:1.31.11-alpine'
      ].join('\n')
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const octokit = mockGithub.getOctokit('fake-token') as any
    octokit.rest.repos.listReleases.mockResolvedValue({
      data: [
        { tag_name: '1.31.12', published_at: '2026-01-02' },
        { tag_name: '1.31.11', published_at: '2026-01-01' }
      ]
    })
    await run()
    expect(mockCore.setFailed).not.toHaveBeenCalled()
    const updated = fs.readFileSync(testManifestPath, 'utf8')
    expect(updated).toContain(
      'FROM nginx/nginx-unprivileged:1.31.12-alpine AS base'
    )
    expect(updated.split('\n')[2]).toBe(
      'FROM nginx/nginx-unprivileged:1.31.12-alpine'
    )
    // Unrelated FROM lines are untouched
    expect(updated).toContain('FROM alpine:3.22')
    expect(mockExec.exec).toHaveBeenCalledWith('git', ['add', testManifestPath])
    expect(octokit.rest.pulls.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'chore: update nginx-unprivileged from 1.31.11-alpine to 1.31.12'
      })
    )
  })

  it('skips Dockerfile updates when all FROM tags are current', async () => {
    const originalInput = mockCore.getInput.getMockImplementation()!
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      if (name === 'type') return 'dockerfile'
      if (name === 'source') return 'dockerhub'
      if (name === 'repo') return 'alpine'
      if (name === 'openai_api_key') return ''
      if (name === 'targets')
        return JSON.stringify([{ file: testManifestPath, path: '' }])
      return originalInput(name)
    })
    fs.writeFileSync(testManifestPath, 'FROM alpine:3.22\n')
    // Mock the Docker Hub API used by DockerHubService (https.get).
    mockHttpsGet.mockImplementation(
      (_url: unknown, _options: unknown, callback: (res: unknown) => void) => {
        const res = new EventEmitter()
        res.statusCode = 200
        setTimeout(() => {
          callback(res)
          res.emit(
            'data',
            JSON.stringify({
              results: [{ name: '3.22', last_updated: '2026-01-01T00:00:00Z' }]
            })
          )
          res.emit('end')
        }, 0)
        return new EventEmitter()
      }
    )
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()
    expect(mockCore.setFailed).not.toHaveBeenCalled()
    expect(fs.readFileSync(testManifestPath, 'utf8')).toBe('FROM alpine:3.22\n')
    expect(mockExec.exec).not.toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['commit'])
    )
  })

  it('removes application if target file is missing', async () => {
    ;(mockCore.getInput as jest.Mock).mockImplementation((name: unknown) => {
      switch (name) {
        case 'repo':
          return 'owner/missing-repo'
        case 'type':
          return 'kubernetes'
        case 'targets':
          return JSON.stringify([{ file: 'non-existent.yaml', path: 'image' }])
        case 'github_token':
          return 'fake-token'
        default:
          return ''
      }
    })

    const configPath = 'versions-config.yaml'
    fs.writeFileSync(
      configPath,
      "applications:\n  - name: 'missing-app'\n    repo: 'owner/missing-repo'\n    file: 'non-existent.yaml'"
    )

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (run as any)()

    const updatedConfig = fs.readFileSync(configPath, 'utf8')
    expect(updatedConfig).not.toContain('owner/missing-repo')
    if (fs.existsSync(configPath)) fs.unlinkSync(configPath)
  })
})
