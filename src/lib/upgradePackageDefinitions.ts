import { isDeepStrictEqual } from 'node:util'
import semver from 'semver'
import { parse, parseRange } from 'semver-utils'
import { type Index } from '../types/IndexType.ts'
import { type Options } from '../types/Options.ts'
import { type VersionResult } from '../types/VersionResult.ts'
import { type VersionSpec } from '../types/VersionSpec.ts'
import getPeerDependenciesFromRegistry from './getPeerDependenciesFromRegistry.ts'
import keyValueBy from './keyValueBy.ts'
import listedDependencies from './listedDependencies.ts'
import { mergePeerDependencies, peersOf, rootOf, satisfiesPeer } from './peerPaths.ts'
import { pickBy } from './pick.ts'
import queryVersions from './queryVersions.ts'
import upgradeDependencies from './upgradeDependencies.ts'

// Synthetic peer map key used only while querying fallback upper bounds (<failedVersion);
// cannot collide with any valid npm package name and is never stored in returned peer maps.
const FALLBACK_UPPER_BOUND_KEY = '<'

type CheckIfInPeerViolationResult = {
  violated: boolean
  filteredUpgradedDependencies: Index<VersionSpec>
  upgradedPeerDependencies: Index<Index<VersionSpec>>
  /** Upgraded packages rejected because their own (or transitive) peer ranges conflicted. */
  selfRejected: Set<string>
}

/**
 * Checks every peer spec in force against the upgraded versions, and rejects the upgrades that violate one. An upgrade
 * whose own peers are violated is rejected. So is an upgrade that violates the peers of a package that stays at its
 * current version, since rejecting an upgrade puts the peers of its current version back in force.
 *
 * @param currentDependencies
 * @param basePeerDependencies The peers of the current versions, which replace the peers of rejected upgrades.
 * @param filteredUpgradedDependencies
 * @param upgradedPeerDependencies
 * @returns Whether there was any violation, the upgrades that are not in violation, and the peers that remain in force
 */
const checkIfInPeerViolation = (
  currentDependencies: Index<VersionSpec>,
  basePeerDependencies: Index<Index<VersionSpec>> | undefined,
  filteredUpgradedDependencies: Index<VersionSpec>,
  upgradedPeerDependencies: Index<Index<VersionSpec>>,
): CheckIfInPeerViolationResult => {
  let upgrades = filteredUpgradedDependencies
  let peerDependencies = upgradedPeerDependencies
  const selfRejected = new Set<string>()
  // rejecting one upgrade can put a peer spec back in force that another upgrade violates, so repeat until none do
  for (;;) {
    const versions = { ...currentDependencies, ...upgrades }
    const rejected = new Set<string>()
    for (const [key, peers] of Object.entries(peerDependencies)) {
      // includes the peers of any transitive dependencies or unlisted peers a package brings in
      const dep = rootOf(key)
      for (const [peer, peerSpec] of Object.entries(peers)) {
        if (satisfiesPeer(versions[peer], peerSpec)) continue
        if (upgrades[dep]) {
          rejected.add(dep)
          selfRejected.add(dep)
        } else if (upgrades[peer]) {
          rejected.add(peer)
        }
      }
    }
    if (rejected.size === 0) break
    upgrades = pickBy(upgrades, (spec, dep) => !rejected.has(dep as string))
    // drop the peers of rejected upgrades, including those of the transitive dependencies they would have brought in
    peerDependencies = mergePeerDependencies(
      basePeerDependencies,
      pickBy(peerDependencies, (spec, key) => !rejected.has(rootOf(key as string))),
    )
  }
  return {
    violated: upgrades !== filteredUpgradedDependencies,
    filteredUpgradedDependencies: upgrades,
    upgradedPeerDependencies: peerDependencies,
    selfRejected,
  }
}

/**
 * Filters version results through options.filterResults and upgrades/filters dependencies according to options.
 */
const resolveUpgradedFromResults = (
  currentDependencies: Index<VersionSpec>,
  latestVersionResults: Index<VersionResult>,
  options: Options,
) => {
  const latestVersions = keyValueBy(latestVersionResults, (dep, result) =>
    result?.version &&
    (!options.filterResults ||
      options.filterResults(dep, {
        currentVersion: currentDependencies[dep],
        currentVersionSemver: parseRange(currentDependencies[dep]),
        upgradedVersion: result.version,
        upgradedVersionSemver: parse(result.version),
      }))
      ? {
          [dep]: result.version,
        }
      : null,
  )

  const upgradedDependencies = upgradeDependencies(currentDependencies, latestVersions, options)

  const filteredUpgradedDependencies = pickBy(upgradedDependencies, (v, dep) => {
    return !options.jsonUpgraded || !options.minimal || !semver.satisfies(latestVersions[dep], currentDependencies[dep])
  })

  const filteredLatestDependencies = pickBy(latestVersions, (spec, dep) => filteredUpgradedDependencies[dep])

  return { latestVersions, filteredUpgradedDependencies, filteredLatestDependencies }
}

/**
 * Merges a peer recursion pass into the previous one. The recursion requeries at the already
 * upgraded spec, so a result with no version means nothing more to upgrade to.
 */
const mergeVersionResults = (previous: Index<VersionResult>, next: Index<VersionResult>): Index<VersionResult> =>
  keyValueBy(next, (dep, result) => ({
    [dep]: !result.version && !result.error && previous[dep]?.version ? previous[dep] : result,
  }))

/**
 * For upgrades whose newest version violated post-upgrade peer constraints, searches downward using
 * strict semver upper bounds (<failedVersion) via the existing peer filter to find the highest lower
 * release above currentDependencies whose direct and transitive peers adhere to the surviving set.
 */
const resolveFallbackUpgrades = async (
  currentDependencies: Index<VersionSpec>,
  rejectedCandidates: Index<string>,
  survivingUpgrades: Index<VersionSpec>,
  versionResults: Index<VersionResult>,
  basePeerDependencies: Index<Index<VersionSpec>> | undefined,
  options: Options,
  listed: string[],
): Promise<{
  upgradedDependencies: Index<VersionSpec>
  versionResults: Index<VersionResult>
  peerDependencies: Index<Index<VersionSpec>>
  acceptedAny: boolean
}> => {
  const acceptedUpgrades: Index<VersionSpec> = { ...survivingUpgrades }
  const mergedResults: Index<VersionResult> = { ...versionResults }
  let currentPeers: Index<Index<VersionSpec>> = { ...(basePeerDependencies ?? {}) }
  const upperBounds: Index<string> = {}
  const pendingDeps: Index<VersionSpec> = {}
  for (const [dep, failedVersion] of Object.entries(rejectedCandidates)) {
    if (semver.valid(failedVersion)) {
      upperBounds[dep] = failedVersion
      pendingDeps[dep] = currentDependencies[dep]
    }
  }
  let acceptedAny = false

  // Each pass strictly lowers at least one package's upper bound or removes it from pendingDeps,
  // guaranteeing termination over the finite set of published versions above currentDependencies.
  while (Object.keys(pendingDeps).length > 0) {
    const upperBoundSpecs = Object.fromEntries(Object.keys(pendingDeps).map(dep => [dep, `<${upperBounds[dep]}`]))
    const fallbackResults = await queryVersions(pendingDeps, {
      ...options,
      cacher: undefined,
      peerDependencies: {
        ...currentPeers,
        [FALLBACK_UPPER_BOUND_KEY]: upperBoundSpecs,
      },
      loglevel: 'silent',
    })

    const { filteredUpgradedDependencies: fallbackUpgraded, filteredLatestDependencies: fallbackLatest } =
      resolveUpgradedFromResults(pendingDeps, fallbackResults, options)

    for (const dep of Object.keys(pendingDeps)) {
      if (!fallbackLatest[dep]) {
        delete pendingDeps[dep]
      }
    }

    if (Object.keys(fallbackLatest).length === 0) break

    const fallbackPeers = await getPeerDependenciesFromRegistry(fallbackLatest, options, listed)
    const combinedUpgrades = { ...acceptedUpgrades, ...fallbackUpgraded }
    const combinedPeers = mergePeerDependencies(currentPeers, fallbackPeers)
    const checked = checkIfInPeerViolation(currentDependencies, currentPeers, combinedUpgrades, combinedPeers)

    const acceptedKeys = Object.keys(acceptedUpgrades)
    const survivingIntact = acceptedKeys.every(
      dep => checked.filteredUpgradedDependencies[dep] === acceptedUpgrades[dep],
    )

    for (const dep of Object.keys(fallbackLatest)) {
      if (survivingIntact && checked.filteredUpgradedDependencies[dep] === fallbackUpgraded[dep]) {
        acceptedUpgrades[dep] = fallbackUpgraded[dep]
        mergedResults[dep] = fallbackResults[dep]
        currentPeers = mergePeerDependencies(currentPeers, Object.fromEntries(peersOf(fallbackPeers, dep)))
        delete pendingDeps[dep]
        acceptedAny = true
      } else {
        const failedVersion = fallbackLatest[dep]
        if (semver.valid(failedVersion) && semver.lt(failedVersion, upperBounds[dep])) {
          upperBounds[dep] = failedVersion
        } else {
          delete pendingDeps[dep]
        }
      }
    }
  }

  return {
    upgradedDependencies: acceptedUpgrades,
    versionResults: mergedResults,
    peerDependencies: currentPeers,
    acceptedAny,
  }
}

export type UpgradePackageDefinitionsResult = [
  upgradedDependencies: Index<VersionSpec>,
  latestVersionResults: Index<VersionResult>,
  upgradedPeerDependencies?: Index<Index<VersionSpec>>,
]

/**
 * Upgrade the dependency declarations in the package data.
 *
 * @param currentDependencies Current dependencies collection (packageName: versionRange)
 * @param options CLI options
 * @returns
 */
export async function upgradePackageDefinitions(
  currentDependencies: Index<VersionSpec>,
  options: Options,
): Promise<UpgradePackageDefinitionsResult> {
  const latestVersionResults = await queryVersions(currentDependencies, options)

  const { filteredUpgradedDependencies, filteredLatestDependencies } = resolveUpgradedFromResults(
    currentDependencies,
    latestVersionResults,
    options,
  )

  let result: UpgradePackageDefinitionsResult = [
    filteredUpgradedDependencies,
    latestVersionResults,
    options.peerDependencies,
  ]

  if (!options.peer || Object.keys(filteredLatestDependencies).length === 0) {
    return result
  }

  const listed = listedDependencies(currentDependencies, options)
  const upgradedPeerDependencies = await getPeerDependenciesFromRegistry(filteredLatestDependencies, options, listed)

  let checkPeerViolationResult: CheckIfInPeerViolationResult

  if (
    isDeepStrictEqual(
      options.peerDependencies,
      mergePeerDependencies(options.peerDependencies, upgradedPeerDependencies),
    )
  ) {
    checkPeerViolationResult = checkIfInPeerViolation(
      currentDependencies,
      options.peerDependencies,
      filteredUpgradedDependencies,
      options.peerDependencies!,
    )
  } else {
    checkPeerViolationResult = {
      violated: false,
      filteredUpgradedDependencies,
      upgradedPeerDependencies,
      selfRejected: new Set(),
    }
  }

  let runCount = 0
  do {
    if (runCount++ > 6) {
      throw new Error(`Stuck in a while loop. Please report an issue`)
    }
    const peerDependenciesAfterUpgrade = mergePeerDependencies(
      options.peerDependencies,
      checkPeerViolationResult.upgradedPeerDependencies,
    )
    if (isDeepStrictEqual(options.peerDependencies, peerDependenciesAfterUpgrade)) {
      // Peers stopped changing. Before returning the surviving upgrades, try falling back any rejected
      // upgrade to the highest lower version whose post-upgrade peers adhere.
      const rejectedCandidates: Index<string> = {}
      const peerBlockedDeps: string[] = []
      for (const dep of Object.keys(result[0])) {
        if (!checkPeerViolationResult.filteredUpgradedDependencies[dep]) {
          if (checkPeerViolationResult.selfRejected.has(dep)) {
            const failedVersion = result[1][dep]?.version ?? filteredLatestDependencies[dep]
            if (failedVersion) {
              rejectedCandidates[dep] = failedVersion
            }
          } else {
            peerBlockedDeps.push(dep)
          }
        }
      }

      if (Object.keys(rejectedCandidates).length > 0 || peerBlockedDeps.length > 0) {
        const fallback =
          Object.keys(rejectedCandidates).length > 0
            ? await resolveFallbackUpgrades(
                currentDependencies,
                rejectedCandidates,
                checkPeerViolationResult.filteredUpgradedDependencies,
                result[1],
                options.peerDependencies,
                options,
                listed,
              )
            : {
                upgradedDependencies: { ...checkPeerViolationResult.filteredUpgradedDependencies },
                versionResults: { ...result[1] },
                peerDependencies: { ...(options.peerDependencies ?? {}) },
                acceptedAny: false,
              }
        // If a fallback changed peers, or if another package was only blocked by a reverted peer range,
        // requery the remaining packages with the settled fallback peers so newly compatible upgrades apply.
        const peersChanged =
          fallback.acceptedAny && !isDeepStrictEqual(options.peerDependencies, fallback.peerDependencies)
        const requeryCurrent = peersChanged
          ? pickBy(
              currentDependencies,
              (_v, dep) => !fallback.upgradedDependencies[dep] && !(dep in rejectedCandidates),
            )
          : Object.fromEntries(peerBlockedDeps.map(dep => [dep, currentDependencies[dep]]))
        if (Object.keys(requeryCurrent).length > 0) {
          const [newUpgradedDependencies, newLatestVersions, newPeerDependencies] = await upgradePackageDefinitions(
            requeryCurrent,
            {
              ...options,
              cacher: undefined,
              peerDependencies: fallback.peerDependencies,
              loglevel: 'silent',
            },
          )
          const combinedUpgrades = { ...fallback.upgradedDependencies, ...newUpgradedDependencies }
          const combinedResults = mergeVersionResults(fallback.versionResults, newLatestVersions)
          const combinedPeers = mergePeerDependencies(fallback.peerDependencies, newPeerDependencies)
          const checkedAfterFallback = checkIfInPeerViolation(
            currentDependencies,
            fallback.peerDependencies,
            combinedUpgrades,
            combinedPeers,
          )
          return [
            checkedAfterFallback.filteredUpgradedDependencies,
            combinedResults,
            checkedAfterFallback.upgradedPeerDependencies,
          ]
        }
        return [fallback.upgradedDependencies, fallback.versionResults, fallback.peerDependencies]
      }

      return [checkPeerViolationResult.filteredUpgradedDependencies, latestVersionResults, options.peerDependencies]
    }
    const [newUpgradedDependencies, newLatestVersions, newPeerDependencies] = await upgradePackageDefinitions(
      { ...currentDependencies, ...checkPeerViolationResult.filteredUpgradedDependencies },
      {
        ...options,
        peerDependencies: peerDependenciesAfterUpgrade,
        loglevel: 'silent',
      },
    )
    result = [
      { ...checkPeerViolationResult.filteredUpgradedDependencies, ...newUpgradedDependencies },
      mergeVersionResults(latestVersionResults, newLatestVersions),
      newPeerDependencies,
    ]
    checkPeerViolationResult = checkIfInPeerViolation(
      currentDependencies,
      options.peerDependencies,
      result[0],
      result[2]!,
    )
  } while (checkPeerViolationResult.violated)

  return result
}

export default upgradePackageDefinitions
