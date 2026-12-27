import { jest } from '@jest/globals'
import fs from 'fs'
import {
  getYamlValue,
  setYamlValue,
  removeApplicationFromConfig,
  updateConfigVersion
} from '../src/file-updater.js'

describe('file-updater', () => {
  const testFile = 'test-update.yaml'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    if (fs.existsSync(testFile)) {
      fs.unlinkSync(testFile)
    }
  })

  // ... existing tests ...

  it('updates a simple value and does not append $3', () => {
    const content = 'image: busybox:1.35'
    fs.writeFileSync(testFile, content)

    setYamlValue(testFile, 'image', '1.37.0', 'kubernetes', false)

    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toBe('image: busybox:1.37.0')
  })

  it('updates the second container in a multi-document manifest without touching nested lists', () => {
    const content = `kind: ServiceAccount
metadata:
  name: app
---
kind: Deployment
spec:
  template:
    spec:
      initContainers:
        - image: busybox:1
      containers:
        - image: other:1
          env:
            - name: FOO
              value: bar
        - name: python
          image: python:3.13-alpine
`
    fs.writeFileSync(testFile, content)
    setYamlValue(
      testFile,
      'spec.template.spec.containers.1.image',
      '3.15.2-alpine',
      'kubernetes',
      false
    )
    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toContain('image: python:3.15.2-alpine')
    expect(updated).toContain('image: other:1')
    expect(updated).toContain('image: busybox:1')
  })

  it('updates a value and preserves trailing comments', () => {
    const content = 'image: busybox:1.35 # stay here'
    fs.writeFileSync(testFile, content)

    setYamlValue(testFile, 'image', '1.37.0', 'kubernetes', false)

    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toBe('image: busybox:1.37.0 # stay here')
  })

  it('handles helm style updates (no repo: in value)', () => {
    const content = 'version: 1.0.0'
    fs.writeFileSync(testFile, content)

    setYamlValue(testFile, 'version', '1.1.0', 'helm', false)

    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toBe('version: 1.1.0')
  })

  it('handles nested paths in kubernetes style', () => {
    const content = `
spec:
  template:
    spec:
      containers:
      - image: myrepo/app:1.0.0
`.trim()
    fs.writeFileSync(testFile, content)

    setYamlValue(
      testFile,
      'spec.template.spec.containers.0.image',
      '1.1.0',
      'kubernetes',
      false
    )

    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toContain('image: myrepo/app:1.1.0')
    expect(updated).not.toContain('$3')
  })

  it('updates the correct image when multiple image keys exist in one file', () => {
    const content = `
spec:
  template:
    spec:
      initContainers:
        - image: wgportal/wg-portal:v2.3.0
          name: configurator
      containers:
        - name: wg-portal
          imagePullPolicy: IfNotPresent
          image: "wgportal/wg-portal:v2.1.1"
`.trim()
    fs.writeFileSync(testFile, content)

    setYamlValue(
      testFile,
      'spec.template.spec.containers.0.image',
      'v2.3.1',
      'kubernetes',
      false
    )
    setYamlValue(
      testFile,
      'spec.template.spec.initContainers.0.image',
      'v2.3.1',
      'kubernetes',
      false
    )

    const updated = fs.readFileSync(testFile, 'utf8')
    expect(updated).toContain('image: wgportal/wg-portal:v2.3.1')
    expect(updated).toContain('image: "wgportal/wg-portal:v2.3.1"')
    expect(updated).not.toContain('v2.1.1')
    expect(updated).not.toContain('v2.3.0')
  })

  describe('getYamlValue with Helm-templated files', () => {
    // Argo CD Application templates contain Helm placeholders like
    // `project: {{ .Values.spec.project }}`, which are not valid raw YAML.
    const templated = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: metallb
  namespace: argocd
spec:
  project: {{ .Values.spec.project }}
  source:
    repoURL: https://metallb.github.io/metallb
    chart: metallb
    targetRevision: 0.16.2
    helm:
      values: |
        controller:
          image:
            tag: "0.16.2"
`

    it('reads a scalar from a file that is not parseable as raw YAML', () => {
      fs.writeFileSync(testFile, templated)
      expect(getYamlValue(testFile, 'spec.source.targetRevision')).toBe(
        '0.16.2'
      )
      expect(getYamlValue(testFile, 'metadata.name')).toBe('metallb')
    })

    it('throws for a templated path that does not exist', () => {
      fs.writeFileSync(testFile, templated)
      expect(() => getYamlValue(testFile, 'spec.source.chartVersion')).toThrow(
        'Could not read YAML path spec.source.chartVersion'
      )
    })

    it('still reads normal YAML through the parser path', () => {
      const content = `spec:\n  template:\n    spec:\n      containers:\n        - image: python:3.13-alpine\n`
      fs.writeFileSync(testFile, content)
      expect(
        getYamlValue(testFile, 'spec.template.spec.containers.0.image')
      ).toBe('python:3.13-alpine')
    })

    it('updates a value inside a Helm-templated manifest', () => {
      fs.writeFileSync(testFile, templated)
      setYamlValue(
        testFile,
        'spec.source.targetRevision',
        '0.17.0',
        'helm',
        false
      )
      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain('targetRevision: 0.17.0')
      expect(updated).toContain('project: {{ .Values.spec.project }}')
    })
  })

  describe('removeApplicationFromConfig', () => {
    it('removes an application from a list', () => {
      const content = `
applications:
  - name: 'traefik'
    repo: 'traefik/traefik-helm-chart'
    type: 'helm'
  - name: 'busybox'
    repo: 'busybox'
    source: 'dockerhub'
`.trim()
      fs.writeFileSync(testFile, content)

      removeApplicationFromConfig(testFile, 'traefik/traefik-helm-chart', false)

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).not.toContain('traefik/traefik-helm-chart')
      expect(updated).toContain('busybox')
    })

    it('removes an application when repo is the first key in the list item', () => {
      const content = `
applications:
  - repo: 'argoproj/argo-cd'
    type: 'manual'
    version: 'v2.12.6'
  - repo: 'other/repo'
    version: 'v1.0.0'
`.trim()
      fs.writeFileSync(testFile, content)

      removeApplicationFromConfig(testFile, 'argoproj/argo-cd', false)

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).not.toContain('argoproj/argo-cd')
      expect(updated).toContain('other/repo')
    })
  })

  describe('updateConfigVersion', () => {
    it('updates an existing version field', () => {
      const content = `
applications:
  - name: 'traefik'
    version: 1.0.0
    repo: 'traefik/traefik-helm-chart'
`.trim()
      fs.writeFileSync(testFile, content)

      updateConfigVersion(
        testFile,
        'traefik/traefik-helm-chart',
        '1.1.0',
        false
      )

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain('version: 1.1.0')
    })

    it('updates when repo is the first key in the list item', () => {
      const content = `
applications:
  - repo: 'argoproj/argo-cd'
    type: 'manual'
    version: 'v2.12.6'
`.trim()
      fs.writeFileSync(testFile, content)

      updateConfigVersion(testFile, 'argoproj/argo-cd', 'v3.0.21', false)

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain('version: v3.0.21')
    })

    it('adds a version field if missing', () => {
      const content = `
applications:
  - name: 'traefik'
    repo: 'traefik/traefik-helm-chart'
`.trim()
      fs.writeFileSync(testFile, content)

      updateConfigVersion(
        testFile,
        'traefik/traefik-helm-chart',
        '1.1.0',
        false
      )

      const updated = fs.readFileSync(testFile, 'utf8')
      expect(updated).toContain('version: 1.1.0')
    })
  })

  describe('dry run behavior', () => {
    it('does not throw error if file missing in dry run (remove)', () => {
      expect(() =>
        removeApplicationFromConfig('missing.yaml', 'some-repo', true)
      ).not.toThrow()
    })

    it('does not throw error if file missing in dry run (update)', () => {
      expect(() =>
        updateConfigVersion('missing.yaml', 'some-repo', '1.1.0', true)
      ).not.toThrow()
    })
  })
})
