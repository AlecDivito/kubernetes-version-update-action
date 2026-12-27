import fs from 'fs'
import { log } from './utils.js'

/** A `FROM <image>:<tag>` line found in a Dockerfile. */
export interface DockerfileFromRef {
  /** 1-based line number of the FROM instruction. */
  line: number
  /** Image reference without the tag, e.g. `alpine` or `nginx/nginx-unprivileged`. */
  image: string
  /** Current tag, e.g. `3.22` or `1.31.11-alpine`. */
  tag: string
  /** Digest suffix when pinned, e.g. `@sha256:...`; empty otherwise. */
  digest: string
  /** The full original line, used to rebuild it after an update. */
  originalLine: string
}

// Matches FROM lines with a tag, including build-stage platform flags.
// Digest-pinned references (image@sha256:...) are matched so they can be
// skipped, and untagged references (image, scratch) are not matched in this
// first iteration.
export const FROM_LINE_REGEX =
  /^(\s*FROM\s+(?:--[\w-]+(?:=\S+)?\s+)*)([^\s@]+):([^@\s]+)(@?[^\s]*)(\s*.*)$/i

/** Parse all tag-bearing FROM lines from Dockerfile content. */
export function parseDockerfileFromLines(content: string): DockerfileFromRef[] {
  const refs: DockerfileFromRef[] = []
  const lines = content.split('\n')
  lines.forEach((line, index) => {
    const match = line.match(FROM_LINE_REGEX)
    if (match) {
      refs.push({
        line: index + 1,
        image: match[2],
        tag: match[3],
        digest: match[4],
        originalLine: line
      })
    }
  })
  return refs
}

/**
 * Find FROM lines in a Dockerfile that reference a specific image.
 * Throws when the file is missing or no FROM line references the image,
 * which lets callers reuse the existing file-missing handling.
 */
export function findDockerfileFromRefs(
  file: string,
  repo: string
): DockerfileFromRef[] {
  if (!fs.existsSync(file)) {
    throw new Error(`File not found: ${file}`)
  }
  const refs = parseDockerfileFromLines(fs.readFileSync(file, 'utf8')).filter(
    (ref) => ref.image === repo.replace(/^docker\.io\//, '')
  )
  if (!refs.length) {
    throw new Error(`No FROM line for image ${repo} found in ${file}`)
  }
  return refs
}

/**
 * Build the new tag for an updated version while preserving the existing
 * image variant suffix (e.g. `1.31.11-alpine` -> `1.32.0-alpine`).
 * `newVersion` may be a bare version or already include the suffix.
 */
export function buildDockerfileTag(
  newVersion: string,
  currentTag: string
): string {
  const suffix = getTagSuffix(currentTag)
  if (!suffix || newVersion.endsWith(suffix)) return newVersion
  return `${newVersion}${suffix}`
}

/**
 * Extract the variant suffix of a tag: everything from the first `-`
 * onwards (e.g. `1.31.11-alpine` -> `-alpine`). Returns an empty string
 * when the tag is a plain version.
 */
export function getTagSuffix(tag: string): string {
  const dash = tag.indexOf('-')
  return dash === -1 ? '' : tag.slice(dash)
}

/**
 * Strip the variant suffix from a Dockerfile tag before version
 * comparison, mirroring the `imageTagSuffix` handling for Kubernetes
 * image values.
 */
export function dockerfileReleaseVersion(
  tag: string,
  suffix: string | undefined
): string {
  const effectiveSuffix = suffix ?? getTagSuffix(tag)
  if (!effectiveSuffix) return tag
  if (!tag.endsWith(effectiveSuffix)) {
    throw new Error(`Image tag ${tag} does not end in ${effectiveSuffix}`)
  }
  return tag.slice(0, -effectiveSuffix.length)
}

/**
 * Replace the tag on every FROM line referencing `repo` in a Dockerfile.
 * Digest-pinned lines are skipped; a configured suffix that does not match
 * a tag is an error, matching the kubernetes imageTagSuffix behavior.
 */
export function setDockerfileFromTag(
  file: string,
  repo: string,
  newVersion: string,
  suffix: string | undefined,
  dryRun: boolean
): void {
  const content = fs.readFileSync(file, 'utf8')
  const refs = parseDockerfileFromLines(content).filter(
    (ref) => ref.image === repo.replace(/^docker\.io\//, '')
  )
  const lines = content.split('\n')

  for (const ref of refs) {
    if (ref.digest) {
      // Digest-pinned references are out of scope for tag updates.
      continue
    }
    // Throws when a configured suffix does not match this tag, matching
    // the kubernetes imageTagSuffix behavior.
    dockerfileReleaseVersion(ref.tag, suffix)
    const newTag = buildDockerfileTag(newVersion, ref.tag)
    const match = ref.originalLine.match(FROM_LINE_REGEX)!
    log(`✍️  Update ${file} -> FROM ${repo}: ${ref.tag} -> ${newTag}`, dryRun)
    if (dryRun) continue
    lines[ref.line - 1] = `${match[1]}${match[2]}:${newTag}${match[5]}`
  }

  if (!dryRun) {
    fs.writeFileSync(file, lines.join('\n'))
  }
}
