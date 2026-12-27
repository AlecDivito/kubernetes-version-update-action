import * as core from '@actions/core'
import * as exec from '@actions/exec'
import fs from 'fs'
import { AppConfig, Release, Target } from './types.js'
import { GitHubService, DockerHubService, OpenAIService } from './services.js'
import { fetchGhcrDigest, fetchGhcrReleases } from './ghcr.js'
import {
  getYamlValue,
  setYamlValue,
  removeApplicationFromConfig,
  updateConfigVersion
} from './file-updater.js'
import {
  findDockerfileFromRefs,
  setDockerfileFromTag,
  dockerfileReleaseVersion
} from './dockerfile.js'
import {
  log,
  normalizeVersion,
  compareVersions,
  isPrerelease,
  applyVersionLag,
  formatRisk,
  setGlobalDryRun,
  getRelevantReleases,
  getLogBuffer,
  generatePrBody
} from './utils.js'

export async function run(): Promise<void> {
  try {
    const maxReleasesInput = core.getInput('max_releases')
    const targetsInput = core.getInput('targets')
    const config: AppConfig = {
      repo: core.getInput('repo', { required: true }),
      type: core.getInput('type') as
        'kubernetes' | 'helm' | 'manual' | 'dockerfile',
      source: core.getInput('source') as 'github' | 'dockerhub' | 'ghcr',
      targets: targetsInput ? JSON.parse(targetsInput) : [],
      version: core.getInput('version'),
      description: core.getInput('description'),
      releaseFilter: core.getInput('release_filter'),
      imageTagSuffix: core.getInput('image_tag_suffix'),
      versionMajor: core.getInput('version_major'),
      openaiConfig: {
        baseURL: core.getInput('openai_base_url'),
        model: core.getInput('openai_model'),
        apiKey: core.getInput('openai_api_key'),
        maxNoteLength: parseInt(
          core.getInput('openai_max_note_length') || '15000'
        )
      },
      maxReleases:
        maxReleasesInput === 'Infinity' || !maxReleasesInput
          ? Infinity
          : parseInt(maxReleasesInput),
      dryRun: core.getInput('dry_run') === 'true',
      githubToken: core.getInput('github_token', { required: true }),
      gitUserName: core.getInput('git_user_name'),
      gitUserEmail: core.getInput('git_user_email'),
      configFile: core.getInput('config_file') || 'versions-config.yaml',
      includePrereleases: core.getInput('include_prereleases') === 'true',
      versionLag: parseInt(core.getInput('version_lag') || '0'),
      versionLagDepth: (core.getInput('version_lag_depth') || 'minor') as
        'major' | 'minor' | 'patch'
    }

    if (config.imageTagSuffix && config.type !== 'kubernetes') {
      throw new Error('image_tag_suffix requires type kubernetes')
    }
    if (config.source === 'ghcr' && config.type !== 'kubernetes') {
      throw new Error('GHCR source requires type kubernetes')
    }
    if (config.type === 'dockerfile') {
      if (config.source !== 'github' && config.source !== 'dockerhub') {
        throw new Error('Dockerfile type requires a github or dockerhub source')
      }
      if (!config.targets.length) {
        throw new Error('Dockerfile type requires at least one target')
      }
      if (config.targets.some((target) => target.releaseAsset)) {
        throw new Error('Dockerfile targets do not support release assets')
      }
    }
    const releaseVersion = (
      tag: string,
      suffix = config.imageTagSuffix
    ): string => {
      if (!suffix) return tag
      if (!tag.endsWith(suffix)) {
        throw new Error(`Image tag ${tag} does not end in ${suffix}`)
      }
      return tag.slice(0, -suffix.length)
    }

    setGlobalDryRun(config.dryRun)

    const [owner, repoName] = config.repo.includes('/')
      ? config.repo.split('/')
      : [null, config.repo]

    const displayName = repoName || config.repo

    const ghService = new GitHubService(config.githubToken)
    const dhService = new DockerHubService()
    const aiService = new OpenAIService(config.openaiConfig)

    log(`🪄 Processing application "${displayName}"`)

    let latestRelease: Release | undefined
    let releases: Release[] = []

    let currentVerRaw = ''
    if (config.type === 'manual') {
      currentVerRaw = config.version || ''
    } else {
      try {
        const firstTarget = config.targets[0]
        if (!firstTarget) throw new Error('No targets defined for application')
        if (firstTarget.releaseAsset)
          throw new Error(
            'First target must be the version, not a release asset'
          )
        if (config.type === 'dockerfile') {
          const fromRefs = findDockerfileFromRefs(firstTarget.file, config.repo)
          currentVerRaw = dockerfileReleaseVersion(
            fromRefs[0].tag,
            config.imageTagSuffix
          )
        } else {
          currentVerRaw =
            getYamlValue(firstTarget.file, firstTarget.path || '') || ''
        }
        if (config.type === 'kubernetes' && currentVerRaw.includes(':')) {
          currentVerRaw = releaseVersion(
            currentVerRaw.split('@')[0].split(':').pop()!,
            firstTarget.imageTagSuffix ?? config.imageTagSuffix
          )
        }
      } catch (e: unknown) {
        if (
          e instanceof Error &&
          (e.message.includes('File not found') || e.message.includes('ENOENT'))
        ) {
          log(`⚠️ Target file not found for "${displayName}".`)
          if (fs.existsSync(config.configFile)) {
            log(
              `🗑️ Application with repo "${config.repo}" seems to be deleted. Removing from config...`
            )
            const branchName = `bot/remove-${repoName || config.repo}`.replace(
              /\//g,
              '-'
            )
            const prTitle = `chore: remove deleted application ${displayName}`

            if (config.dryRun) {
              log(`💻 git checkout -B ${branchName}`)
              removeApplicationFromConfig(config.configFile, config.repo, true)
              log(`💻 git add ${config.configFile}`)
              log(`💻 git commit -m "${prTitle}"`)
              log(`💻 git push origin ${branchName} --force`)
            } else {
              await exec.exec('git', [
                'config',
                'user.name',
                config.gitUserName
              ])
              await exec.exec('git', [
                'config',
                'user.email',
                config.gitUserEmail
              ])
              await exec.exec('git', ['checkout', '-B', branchName])
              removeApplicationFromConfig(config.configFile, config.repo, false)
              await exec.exec('git', ['add', config.configFile])
              await exec.exec('git', ['commit', '-m', prTitle])
              await exec.exec('git', ['push', 'origin', branchName, '--force'])

              const [contextOwner, contextRepo] =
                process.env.GITHUB_REPOSITORY!.split('/')
              await ghService.createOrUpdatePullRequest(
                contextOwner,
                contextRepo,
                prTitle,
                branchName,
                'main',
                `The application **${displayName}** was tracked in the configuration but its target files are missing. This PR removes it from the tracking configuration.`,
                [{ name: 'cleanup', color: 'cccccc' }]
              )
            }
            return
          } else {
            log(`⚠️ ${config.configFile} not found. Skipping auto-removal.`)
          }
        }
        throw e
      }
    }

    if (config.source === 'dockerhub') {
      latestRelease = await dhService.fetchLatestTag(
        config.repo,
        currentVerRaw,
        config.maxReleases
      )
    } else {
      if (!owner || !repoName)
        throw new Error(`Invalid repo format for GitHub source: ${config.repo}`)

      releases =
        config.source === 'ghcr'
          ? await fetchGhcrReleases(
              config.repo,
              config.imageTagSuffix || '',
              config.versionMajor || ''
            )
          : await ghService.fetchAllReleases(
              owner,
              repoName,
              currentVerRaw,
              config.maxReleases
            )

      // Sort releases semantically to ensure the truly "latest" version is first
      releases.sort((a, b) => compareVersions(b.tag_name, a.tag_name))

      // Filter out prereleases unless configured otherwise or current is a prerelease
      // This should happen BEFORE version lag so that lag is calculated relative to the allowed track
      const currentIsPrerelease = isPrerelease(currentVerRaw)
      if (!config.includePrereleases && !currentIsPrerelease) {
        releases = releases.filter((r) => !isPrerelease(r.tag_name))
      }
      if (config.source === 'ghcr') {
        releases = releases.filter(
          (r) => compareVersions(r.tag_name, currentVerRaw) >= 0
        )
      }

      // Apply version lag if configured
      if (config.versionLag > 0) {
        const originalCount = releases.length
        releases = applyVersionLag(
          releases,
          config.versionLag,
          config.versionLagDepth
        )
        if (releases.length < originalCount) {
          const sliceEnd =
            config.versionLagDepth === 'major'
              ? 1
              : config.versionLagDepth === 'minor'
                ? 2
                : 3

          const targetGroup = normalizeVersion(releases[0].tag_name)
            .split('.')
            .slice(0, sliceEnd)
            .join('.')
          log(
            `⏳ Version lag is active. Skipping ${config.versionLag} ${config.versionLagDepth} version(s). Target version group is ${targetGroup}.x`
          )
        }
      }

      if (config.releaseFilter) {
        const filtered = releases.find(
          (r) =>
            r.tag_name.includes(config.releaseFilter!) ||
            (r.name && r.name.includes(config.releaseFilter!))
        )
        if (!filtered)
          throw new Error(
            `No release found matching filter: ${config.releaseFilter}`
          )
        latestRelease = filtered
      } else {
        latestRelease = releases[0]
      }
    }

    if (!latestRelease) {
      log(`✅ "${displayName}" is already up to date or no releases found.`)
      return
    }

    const latestVerNormalized = normalizeVersion(latestRelease.tag_name)
    const updatesNeeded: {
      target?: Target
      currentVerRaw: string
      targetVersion: string
      isManual?: boolean
    }[] = []

    const currentVersionFrom = normalizeVersion(currentVerRaw)

    if (config.type === 'manual') {
      if (
        latestVerNormalized &&
        currentVersionFrom &&
        latestVerNormalized !== currentVersionFrom
      ) {
        const targetVersion =
          currentVerRaw.startsWith('v') && !latestVerNormalized.startsWith('v')
            ? `v${latestVerNormalized}`
            : latestVerNormalized
        updatesNeeded.push({
          currentVerRaw,
          targetVersion,
          isManual: true
        })
      }
    } else {
      let ghcrDigest: string | undefined
      for (const target of config.targets.filter(
        (item) => !item.releaseAsset
      )) {
        let tCurrentVerRaw: string
        if (config.type === 'dockerfile') {
          // A Dockerfile may pin several FROM lines at different versions,
          // so each FROM line is treated as its own potential update and
          // keeps its own current version. The file is only written once,
          // so at most one update entry is recorded per target file.
          const refs = findDockerfileFromRefs(target.file, config.repo)
          for (const ref of refs) {
            if (ref.digest) continue
            const refCurrentVerRaw = dockerfileReleaseVersion(
              ref.tag,
              config.imageTagSuffix
            )
            const refCurrentVerNormalized = normalizeVersion(refCurrentVerRaw)
            if (
              latestVerNormalized &&
              refCurrentVerNormalized &&
              latestVerNormalized !== refCurrentVerNormalized
            ) {
              updatesNeeded.push({
                target,
                currentVerRaw: refCurrentVerRaw,
                targetVersion: latestVerNormalized
              })
              break
            }
          }
          continue
        } else {
          const imageValue = getYamlValue(target.file, target.path || '') || ''
          tCurrentVerRaw = imageValue
          if (config.type === 'kubernetes' && tCurrentVerRaw.includes(':')) {
            tCurrentVerRaw = releaseVersion(
              tCurrentVerRaw.split('@')[0].split(':').pop()!,
              target.imageTagSuffix ?? config.imageTagSuffix
            )
          }

          const tCurrentVerNormalized = normalizeVersion(tCurrentVerRaw)
          if (
            latestVerNormalized &&
            tCurrentVerNormalized &&
            latestVerNormalized !== tCurrentVerNormalized
          ) {
            const targetVersion =
              tCurrentVerRaw.startsWith('v') &&
              !latestVerNormalized.startsWith('v')
                ? `v${latestVerNormalized}`
                : latestVerNormalized

            let imageTag =
              targetVersion +
              (target.imageTagSuffix ?? config.imageTagSuffix ?? '')
            if (imageValue.includes('@')) {
              if (
                config.source !== 'ghcr' ||
                !imageValue.startsWith(`ghcr.io/${config.repo}:`)
              ) {
                throw new Error(
                  'Digest-pinned images require a matching GHCR source'
                )
              }
              ghcrDigest ??= await fetchGhcrDigest(config.repo, imageTag)
              imageTag += `@${ghcrDigest}`
            }
            updatesNeeded.push({
              target,
              currentVerRaw: tCurrentVerRaw,
              targetVersion: imageTag
            })
          }
        }
      }
    }

    const assetTargets = config.targets.filter((target) => target.releaseAsset)
    if (assetTargets.length) {
      if (
        config.source !== 'github' ||
        config.type !== 'kubernetes' ||
        !owner ||
        !repoName ||
        !config.targets.some((target) => !target.releaseAsset)
      ) {
        throw new Error(
          'Release assets require a GitHub version target and kubernetes type'
        )
      }
      const digests = await ghService.fetchReleaseAssetDigests(
        owner,
        repoName,
        latestRelease.tag_name,
        assetTargets.map((target) => target.releaseAsset!)
      )
      for (const target of assetTargets) {
        const current = getYamlValue(target.file, target.path || '') || ''
        const digest = digests.get(target.releaseAsset!)!
        if (!/^[a-f0-9]{64}$/.test(current))
          throw new Error(
            `Invalid current asset digest: ${target.releaseAsset}`
          )
        if (current !== digest) {
          if (updatesNeeded.length === 0)
            throw new Error(
              `Digest changed without a version change: ${target.releaseAsset}`
            )
          updatesNeeded.push({
            target,
            currentVerRaw: current,
            targetVersion: digest
          })
        }
      }
    }

    if (updatesNeeded.length === 0) {
      log(
        `✅ "${displayName}" is already up to date (${latestRelease.tag_name})`
      )
      return
    }

    log(
      `💡 Latest version is ${latestRelease.tag_name} (${latestVerNormalized})`
    )

    // Get all releases that are part of this update
    const currentVerRawForReleases = updatesNeeded[0].currentVerRaw
    const sourceReleases =
      config.source === 'dockerhub' ? [latestRelease] : releases
    const relevantReleases = getRelevantReleases(
      sourceReleases,
      currentVerRawForReleases,
      config.maxReleases
    )

    let aiAssessment = null
    if (config.openaiConfig?.apiKey && relevantReleases.length > 0) {
      aiAssessment = await aiService.analyzeRisks(
        displayName,
        currentVerRawForReleases,
        relevantReleases,
        config.openaiConfig.model!,
        config.maxReleases,
        config.description,
        config.openaiConfig.maxNoteLength
      )
    } else if (relevantReleases.length > 0) {
      log('⚠️ AI analysis skipped: OPENAI_API_KEY is not configured.')
    }

    log(
      `🚀 Updating ${displayName} (${config.repo}): ${updatesNeeded.length} target(s) need updates`
    )

    if (aiAssessment) {
      log(
        `📊 AI Overall Risk: [${formatRisk(aiAssessment.overallRisk)}] ${aiAssessment.overallWorryFree ? '✅ Worry-free' : '⚠️ Proceed with caution'}`
      )
      for (const rel of aiAssessment.releases) {
        const dateStr = rel.published_at
          ? new Date(rel.published_at).toLocaleDateString()
          : 'unknown date'
        log(
          `   - ${rel.tag_name} (${dateStr}): [${formatRisk(rel.risk)}] ${rel.summary}`
        )
        if (rel.risk !== 'None' && rel.recommendations) {
          log(`     💡 Recommendation: ${rel.recommendations}`)
        }
      }
    } else {
      log(`📦 Found ${relevantReleases.length} release(s) to apply.`)
      for (const rel of relevantReleases) {
        const dateStr = rel.published_at
          ? new Date(rel.published_at).toLocaleDateString()
          : 'unknown date'
        log(`   - ${rel.tag_name} (${dateStr})`)
      }
    }

    const branchName =
      `bot/update-${repoName || config.repo}-${latestVerNormalized}`.replace(
        /\//g,
        '-'
      )

    const prTitle = `chore: update ${displayName} from ${currentVersionFrom} to ${latestVerNormalized}`

    if (config.dryRun) {
      log(`💻 git config user.name "${config.gitUserName}"`)
      log(`💻 git config user.email "${config.gitUserEmail}"`)
      log(`💻 git checkout -B ${branchName}`)
      for (const update of updatesNeeded) {
        if (update.isManual) {
          log(
            `   - ${config.configFile} -> ${displayName}: ${update.currentVerRaw} -> ${update.targetVersion}`
          )
          updateConfigVersion(
            config.configFile,
            config.repo,
            update.targetVersion,
            true
          )
          log(`💻 git add ${config.configFile}`)
        } else if (update.target) {
          log(
            `   - ${update.target.file}${config.type === 'dockerfile' ? ` -> FROM ${config.repo}` : ` -> ${update.target.path}`}: ${update.currentVerRaw} -> ${update.targetVersion}`
          )
          if (config.type === 'dockerfile') {
            setDockerfileFromTag(
              update.target.file,
              config.repo,
              update.targetVersion,
              update.target.imageTagSuffix ?? config.imageTagSuffix,
              true
            )
          } else {
            setYamlValue(
              update.target.file,
              update.target.path || '',
              update.targetVersion,
              config.type as 'kubernetes' | 'helm',
              true
            )
          }
          log(`💻 git add ${update.target.file}`)
        }
      }
      log(`💻 git commit -m "${prTitle}"`)
      log(`💻 git push origin ${branchName} --force`)
      log(`💻 git checkout main`)
      log(`\n👏 All checks completed.`)
      return
    }

    // Git Operations
    // -B will create the branch if it doesn't exist, or reset it if it does
    await exec.exec('git', ['config', 'user.name', config.gitUserName])
    await exec.exec('git', ['config', 'user.email', config.gitUserEmail])
    await exec.exec('git', ['checkout', '-B', branchName])

    for (const update of updatesNeeded) {
      if (update.isManual) {
        log(
          `   - ${config.configFile} -> ${displayName}: ${update.currentVerRaw} -> ${update.targetVersion}`
        )
        updateConfigVersion(
          config.configFile,
          config.repo,
          update.targetVersion,
          false
        )
        await exec.exec('git', ['add', config.configFile])
      } else if (update.target) {
        log(
          `   - ${update.target.file}${config.type === 'dockerfile' ? ` -> FROM ${config.repo}` : ` -> ${update.target.path}`}: ${update.currentVerRaw} -> ${update.targetVersion}`
        )
        if (config.type === 'dockerfile') {
          setDockerfileFromTag(
            update.target.file,
            config.repo,
            update.targetVersion,
            update.target.imageTagSuffix ?? config.imageTagSuffix,
            false
          )
        } else {
          setYamlValue(
            update.target.file,
            update.target.path || '',
            update.targetVersion,
            config.type as 'kubernetes' | 'helm',
            false
          )
        }
        await exec.exec('git', ['add', update.target.file])
      }
    }

    await exec.exec('git', ['commit', '-m', prTitle])
    await exec.exec('git', ['push', 'origin', branchName, '--force'])

    // PR Creation
    const prBody = generatePrBody(
      displayName,
      aiAssessment,
      relevantReleases,
      getLogBuffer()
    )

    const [contextOwner, contextRepo] =
      process.env.GITHUB_REPOSITORY!.split('/')

    const branchPrefix = `bot/update-${repoName || config.repo}-`.replace(
      /\//g,
      '-'
    )

    await ghService.closeOutdatedPullRequests(
      contextOwner,
      contextRepo,
      branchPrefix,
      branchName
    )

    const labels: { name: string; color: string }[] = []
    if (aiAssessment) {
      const riskColors: Record<string, string> = {
        None: '0e8a16',
        Low: 'fbca04',
        Medium: 'e99695',
        High: 'd93f0b'
      }
      labels.push({
        name: `Risk: ${aiAssessment.overallRisk}`,
        color: riskColors[aiAssessment.overallRisk] || 'cccccc'
      })
      if (aiAssessment.overallWorryFree) {
        labels.push({ name: 'Worry-free', color: 'c2e0c6' })
      }
    }

    await ghService.createOrUpdatePullRequest(
      contextOwner,
      contextRepo,
      prTitle,
      branchName,
      'main',
      prBody,
      labels
    )

    await exec.exec('git', ['checkout', 'main'])
  } catch (error: unknown) {
    core.setFailed(error instanceof Error ? error.message : 'Unknown error')
  }
}
