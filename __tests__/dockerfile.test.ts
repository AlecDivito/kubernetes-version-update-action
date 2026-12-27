import fs from 'fs'
import {
  parseDockerfileFromLines,
  findDockerfileFromRefs,
  buildDockerfileTag,
  getTagSuffix,
  dockerfileReleaseVersion,
  setDockerfileFromTag
} from '../src/dockerfile.js'

describe('dockerfile', () => {
  const testFile = 'test-Dockerfile'

  afterEach(() => {
    if (fs.existsSync(testFile)) {
      fs.unlinkSync(testFile)
    }
  })

  describe('parseDockerfileFromLines', () => {
    it('parses tagged FROM lines including registries and tags with suffixes', () => {
      const content = [
        'FROM alpine:3.22 AS base',
        'FROM mikefarah/yq:4.55.1@sha256:abc  # pinned',
        'FROM nginx/nginx-unprivileged:1.31.11-alpine',
        'FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS build',
        'FROM scratch',
        'FROM busybox',
        'FROM $BASE_IMAGE:latest'
      ].join('\n')
      const refs = parseDockerfileFromLines(content)
      expect(refs).toEqual([
        {
          line: 1,
          image: 'alpine',
          tag: '3.22',
          digest: '',
          originalLine: 'FROM alpine:3.22 AS base'
        },
        {
          line: 2,
          image: 'mikefarah/yq',
          tag: '4.55.1',
          digest: '@sha256:abc',
          originalLine: 'FROM mikefarah/yq:4.55.1@sha256:abc  # pinned'
        },
        {
          line: 3,
          image: 'nginx/nginx-unprivileged',
          tag: '1.31.11-alpine',
          digest: '',
          originalLine: 'FROM nginx/nginx-unprivileged:1.31.11-alpine'
        },
        {
          line: 4,
          image: 'golang',
          tag: '1.24-bookworm',
          digest: '',
          originalLine:
            'FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS build'
        },
        {
          line: 7,
          image: '$BASE_IMAGE',
          tag: 'latest',
          digest: '',
          originalLine: 'FROM $BASE_IMAGE:latest'
        }
      ])
    })

    it('is case insensitive for the FROM instruction', () => {
      const refs = parseDockerfileFromLines('from alpine:3.22')
      expect(refs).toHaveLength(1)
      expect(refs[0].image).toBe('alpine')
      expect(refs[0].tag).toBe('3.22')
    })

    it('ignores comments and non-FROM instructions', () => {
      const refs = parseDockerfileFromLines(
        '# FROM alpine:3.22\nRUN apt-get install foo\nCOPY alpine:3.22 /tmp'
      )
      expect(refs).toHaveLength(0)
    })
  })

  describe('findDockerfileFromRefs', () => {
    it('throws when the file is missing', () => {
      expect(() =>
        findDockerfileFromRefs('no-such-Dockerfile', 'alpine')
      ).toThrow(/File not found/)
    })

    it('throws when the file has no FROM line for the image', () => {
      fs.writeFileSync(testFile, 'FROM alpine:3.22')
      expect(() => findDockerfileFromRefs(testFile, 'nginx')).toThrow(
        /No FROM line for image nginx/
      )
    })

    it('returns every FROM line referencing the image', () => {
      fs.writeFileSync(
        testFile,
        'FROM alpine:3.22 AS one\nFROM alpine:3.21 AS two\nFROM nginx:1.27\n'
      )
      const refs = findDockerfileFromRefs(testFile, 'alpine')
      expect(refs.map((r) => r.tag)).toEqual(['3.22', '3.21'])
    })

    it('matches dockerhub repo names written with the docker.io prefix', () => {
      fs.writeFileSync(testFile, 'FROM alpine:3.22')
      const refs = findDockerfileFromRefs(testFile, 'docker.io/alpine')
      expect(refs.map((r) => r.tag)).toEqual(['3.22'])
    })
  })

  describe('getTagSuffix', () => {
    it('returns the variant suffix of suffixed tags', () => {
      expect(getTagSuffix('1.31.11-alpine')).toBe('-alpine')
      expect(getTagSuffix('3.22')).toBe('')
      expect(getTagSuffix('1.24-bookworm')).toBe('-bookworm')
      expect(getTagSuffix('latest')).toBe('')
    })
  })

  describe('buildDockerfileTag', () => {
    it('preserves the suffix of the current tag', () => {
      expect(buildDockerfileTag('1.32.0', '1.31.11-alpine')).toBe(
        '1.32.0-alpine'
      )
      expect(buildDockerfileTag('3.23', '3.22')).toBe('3.23')
    })

    it('does not double the suffix when it is already present', () => {
      expect(buildDockerfileTag('1.32.0-alpine', '1.31.11-alpine')).toBe(
        '1.32.0-alpine'
      )
    })
  })

  describe('dockerfileReleaseVersion', () => {
    it('strips the inferred suffix', () => {
      expect(dockerfileReleaseVersion('1.31.11-alpine', undefined)).toBe(
        '1.31.11'
      )
      expect(dockerfileReleaseVersion('3.22', undefined)).toBe('3.22')
    })

    it('strips the configured suffix and errors on mismatch', () => {
      expect(dockerfileReleaseVersion('1.31.11-alpine', '-alpine')).toBe(
        '1.31.11'
      )
      expect(() => dockerfileReleaseVersion('1.31.11-slim', '-alpine')).toThrow(
        /does not end in -alpine/
      )
    })
  })

  describe('setDockerfileFromTag', () => {
    it('updates every FROM line for the image, preserving the suffix', () => {
      const content = [
        'FROM nginx/nginx-unprivileged:1.31.11-alpine AS base',
        '# keep me',
        'FROM nginx/nginx-unprivileged:1.31.11-alpine',
        'FROM alpine:3.22'
      ].join('\n')
      fs.writeFileSync(testFile, content)

      setDockerfileFromTag(
        testFile,
        'nginx/nginx-unprivileged',
        '1.31.12',
        undefined,
        false
      )

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain(
        'FROM nginx/nginx-unprivileged:1.31.12-alpine AS base'
      )
      expect(updated).toContain(
        'FROM nginx/nginx-unprivileged:1.31.12-alpine\n'
      )
      expect(updated).toContain('FROM alpine:3.22')
      expect(updated).toContain('# keep me')
    })

    it('updates a plain tag without a suffix', () => {
      fs.writeFileSync(testFile, 'FROM alpine:3.22 AS base')
      setDockerfileFromTag(testFile, 'alpine', '3.23', undefined, false)
      expect(fs.readFileSync(testFile, 'utf8')).toBe('FROM alpine:3.23 AS base')
    })

    it('skips digest-pinned FROM lines', () => {
      const content = 'FROM mikefarah/yq:4.55.1@sha256:abc\n'
      fs.writeFileSync(testFile, content)
      setDockerfileFromTag(testFile, 'mikefarah/yq', '4.56.0', undefined, false)
      expect(fs.readFileSync(testFile, 'utf8')).toBe(content)
    })

    it('skips digest-pinned lines but updates plain tags of the same image', () => {
      const content =
        'FROM mikefarah/yq:4.55.1@sha256:abc\nFROM mikefarah/yq:4.55.1\n'
      fs.writeFileSync(testFile, content)
      setDockerfileFromTag(testFile, 'mikefarah/yq', '4.56.0', undefined, false)
      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain('FROM mikefarah/yq:4.55.1@sha256:abc\n')
      expect(updated).toContain('FROM mikefarah/yq:4.56.0\n')
    })

    it('does not write when dry run is true', () => {
      const content = 'FROM alpine:3.22'
      fs.writeFileSync(testFile, content)
      setDockerfileFromTag(testFile, 'alpine', '3.23', undefined, true)
      expect(fs.readFileSync(testFile, 'utf8')).toBe(content)
    })

    it('errors when a configured suffix does not match the tag', () => {
      fs.writeFileSync(testFile, 'FROM alpine:3.22-slim')
      expect(() =>
        setDockerfileFromTag(testFile, 'alpine', '3.23', '-alpine', false)
      ).toThrow(/does not end in -alpine/)
      expect(fs.readFileSync(testFile, 'utf8')).toBe('FROM alpine:3.22-slim')
    })
  })
})
