import pMap from 'p-map'
import semver from 'semver'
import { type Index } from '../types/IndexType.ts'
import { type Options } from '../types/Options.ts'
import { type DependencyMetadata } from '../types/PackageManager.ts'
import { type Version } from '../types/Version.ts'
import { type VersionSpec } from '../types/VersionSpec.ts'
import getPackageManager from './getPackageManager.ts'
import isPackageManagerProtocol from './isPackageManagerProtocol.ts'
import { createProgressBar, errorText, print } from './logging.ts'
import { PEER_PATH_SEPARATOR, peersOf, rootOf } from './peerPaths.ts'
import resolveDistTagsInPeerDependencies from './resolveDistTagsInPeerDependencies.ts'
import { isGitHubUrl, isWildcard, parseNpmAlias } from './version-util.ts'

type CircularData =
  | {
      isCircular: true
      offendingPackage: string
    }
  | {
      isCircular: false
    }

/**
 * Checks if the specified root package creates a loop of peer dependencies (directly or via transitive entries)
 * by traversing root-to-root peer edges to find a cycle.
 *
 * If a cycle is found, the offending peer dependency of the specified package is returned.
 */
function isCircularPeer(peerDependencies: Index<Index<string>>, packageName: string): CircularData {
  // aggregate direct and transitive peer targets per root package
  const peersByRoot = new Map<string, Set<string>>()
  for (const [key, peers] of Object.entries(peerDependencies)) {
    const root = rootOf(key)
    let targets = peersByRoot.get(root)
    if (!targets) {
      targets = new Set()
      peersByRoot.set(root, targets)
    }
    for (const peer of Object.keys(peers)) {
      targets.add(peer)
    }
  }

  const visited = new Set<string>()
  let queue = [[packageName]]
  while (queue.length > 0) {
    const nextQueue = []
    for (const path of queue) {
      const head = path[0]
      if (visited.has(head)) continue
      visited.add(head)
      const parents = peersByRoot.get(head)
      if (!parents) continue
      for (const name of parents) {
        if (name === path.at(-1)) {
          return {
            isCircular: true,
            offendingPackage: path[path.length - 2] ?? name,
          }
        }
        nextQueue.push([name, ...path])
      }
    }
    queue = nextQueue
  }
  return {
    isCircular: false,
  }
}

/**
 * Fetches peer dependency constraints from the registry for each package in packageMap.
 * When `listed` is given, transitive runtime dependencies and unlisted non-optional peer dependencies are also walked
 * so peer requirements declared deeper in the dependency tree constrain listed packages.
 *
 * @param packageMap   An object whose keys are package name and values are version
 * @param [options={}] Options.
 * @param [listed]     Every package listed in the project manifest.
 * @returns Promised {packageOrPath: peer dependencies} collection
 */
async function getPeerDependenciesFromRegistry(
  packageMap: Index<Version>,
  options: Options,
  listed?: Iterable<string>,
) {
  const packageManager = getPackageManager(options, options.packageManager)
  if (!packageManager.getPeerDependencies && !packageManager.getDependencyMetadata) return {}

  const bar = createProgressBar(options, Object.keys(packageMap).length)

  const packageEntries = Object.entries(packageMap)
  const failed: string[] = []
  // several packages often bring in the same transitive dependency, so each lookup is shared within this call
  const lookups = new Map<string, Promise<DependencyMetadata>>()

  /**
   * Fetches dependency metadata for a package at an exact version or range.
   */
  const fetchMetadata = (pkg: string, version: Version, transitive = false): Promise<DependencyMetadata> => {
    const key = `${pkg}@${version}`
    if (!listed && !transitive) {
      const cached = options.cacher?.getPeers(pkg, version)
      if (cached) {
        return Promise.resolve({ peerDependencies: cached })
      }
    }
    const existing = lookups.get(key)
    if (existing) return existing

    const promise = (async (): Promise<DependencyMetadata> => {
      if (
        !version ||
        isPackageManagerProtocol(version) ||
        isGitHubUrl(version) ||
        // an unlisted peer required at any version resolves to the latest, so still look it up
        (!transitive && isWildcard(version))
      ) {
        // the registry has nothing to look up for these, so do not report them as unfetchable
        return {}
      }
      try {
        const metadata = packageManager.getDependencyMetadata
          ? await packageManager.getDependencyMetadata(pkg, version, options)
          : { peerDependencies: await packageManager.getPeerDependencies!(pkg, version, options) }
        if (!transitive && (!version || !!semver.valid(version))) {
          options.cacher?.setPeers(pkg, version, metadata.peerDependencies || {})
        }
        return metadata
      } catch (err) {
        // one unreachable package should not abort the run; transitive failures are logged only under --verbose
        if (!transitive) failed.push(pkg)
        print(options, `\nFailed to get the peer dependencies of ${pkg}@${version}:\n${errorText(err)}`, 'verbose')
        return {}
      }
    })()

    lookups.set(key, promise)
    return promise
  }

  const results = await pMap(
    packageEntries,
    async ([pkg, version]) => {
      const metadata = await fetchMetadata(pkg, version, false)
      if (bar) {
        bar.tick()
      }
      return { pkg, version, metadata }
    },
    { concurrency: options.concurrency },
  )

  const peerDepsMap: Index<Index<string>> = {}
  for (const { pkg, metadata } of results) {
    peerDepsMap[pkg] = { ...(metadata.peerDependencies || {}) }
  }

  // walk transitive runtime dependencies and unlisted non-optional peer dependencies
  if (listed) {
    const listedNames = new Set(listed)

    type Node = {
      root: string
      path: string
      chain: string[]
      ancestorPeerSpecs: Map<string, Set<VersionSpec>>
      dependencies: Index<VersionSpec>
      peerDependencies: Index<VersionSpec>
      peerDependenciesMeta: Index<{ optional?: boolean }>
    }

    /** Copies ancestor peer specs and adds the specs declared by the current node. */
    const extendAncestorPeerSpecs = (
      base: Map<string, Set<VersionSpec>>,
      peers: Index<VersionSpec>,
    ): Map<string, Set<VersionSpec>> => {
      const copy = new Map<string, Set<VersionSpec>>()
      for (const [peer, specs] of base) {
        copy.set(peer, new Set(specs))
      }
      for (const [peer, spec] of Object.entries(peers)) {
        let specs = copy.get(peer)
        if (!specs) {
          specs = new Set()
          copy.set(peer, specs)
        }
        specs.add(spec)
      }
      return copy
    }

    /** Resolves an npm: alias if present and returns null if the edge should not be followed. */
    const normalizeEdge = (node: Node, rawName: string, rawSpec: VersionSpec): [string, VersionSpec] | null => {
      const alias = parseNpmAlias(rawSpec)
      const [targetPkg, targetSpec] = alias || [rawName, rawSpec]
      if (
        !targetSpec ||
        listedNames.has(targetPkg) ||
        node.chain.includes(targetPkg) ||
        isPackageManagerProtocol(targetSpec) ||
        isGitHubUrl(targetSpec) ||
        !semver.validRange(targetSpec)
      ) {
        return null
      }
      return [targetPkg, targetSpec]
    }

    // each root tracks its own visited package@spec and package@resolvedVersion pairs so a transitive package
    // required at multiple ranges is checked at each distinct resolved version without duplicate paths
    const seen = new Map<string, Set<string>>()
    const seenResolved = new Map<string, Set<string>>()
    let frontier: Node[] = results.map(({ pkg, metadata }) => {
      const directPeers = metadata.peerDependencies || {}
      return {
        root: pkg,
        path: pkg,
        chain: [pkg],
        ancestorPeerSpecs: extendAncestorPeerSpecs(new Map(), directPeers),
        dependencies: metadata.dependencies || {},
        peerDependencies: directPeers,
        peerDependenciesMeta: metadata.peerDependenciesMeta || {},
      }
    })

    while (frontier.length > 0) {
      const next: {
        root: string
        path: string
        chain: string[]
        ancestorPeerSpecs: Map<string, Set<VersionSpec>>
        pkg: string
        spec: VersionSpec
      }[] = []
      for (const node of frontier) {
        const seenByRoot = seen.get(node.root) ?? seen.set(node.root, new Set()).get(node.root)!

        const edges: [string, VersionSpec][] = [
          ...Object.entries(node.dependencies),
          // optional unlisted peers are not installed unless another package requires them
          ...Object.entries(node.peerDependencies).filter(
            ([peerName]) => !node.peerDependenciesMeta[peerName]?.optional,
          ),
        ]

        for (const [depName, rawSpec] of edges) {
          const edge = normalizeEdge(node, depName, rawSpec)
          if (!edge) continue
          const [targetPkg, targetSpec] = edge
          const key = `${targetPkg}@${targetSpec}`
          if (seenByRoot.has(key)) continue
          seenByRoot.add(key)
          next.push({
            root: node.root,
            path: `${node.path}${PEER_PATH_SEPARATOR}${targetPkg}`,
            chain: [...node.chain, targetPkg],
            ancestorPeerSpecs: node.ancestorPeerSpecs,
            pkg: targetPkg,
            spec: targetSpec,
          })
        }
      }

      const fetched = await pMap(
        next,
        async item => {
          const metadata = await fetchMetadata(item.pkg, item.spec, true)
          return { ...item, metadata }
        },
        { concurrency: options.concurrency },
      )

      const nextFrontier: Node[] = []
      for (const { root, path, chain, ancestorPeerSpecs, pkg, metadata } of fetched) {
        if (metadata.version) {
          const resolvedByRoot = seenResolved.get(root) ?? seenResolved.set(root, new Set()).get(root)!
          const resolvedKey = `${pkg}@${metadata.version}`
          if (resolvedByRoot.has(resolvedKey)) continue
          resolvedByRoot.add(resolvedKey)
        }

        const allPeers = metadata.peerDependencies || {}
        // record only peer constraints targeting listed packages that are not ancestors on this chain
        // and are not already identically declared by an ancestor on this chain
        const relevantPeers = Object.fromEntries(
          Object.entries(allPeers).filter(
            ([peer, peerSpec]) =>
              listedNames.has(peer) && !chain.includes(peer) && !ancestorPeerSpecs.get(peer)?.has(peerSpec),
          ),
        )
        if (Object.keys(relevantPeers).length > 0) {
          peerDepsMap[path] = relevantPeers
        }
        nextFrontier.push({
          root,
          path,
          chain,
          ancestorPeerSpecs: extendAncestorPeerSpecs(ancestorPeerSpecs, allPeers),
          dependencies: metadata.dependencies || {},
          peerDependencies: allPeers,
          peerDependenciesMeta: metadata.peerDependenciesMeta || {},
        })
      }
      frontier = nextFrontier
    }
  }

  // break circular peer chains between root packages (direct or transitive)
  const activePeerDepsMap: Index<Index<string>> = {}
  for (const { pkg } of results) {
    for (const [key, peers] of peersOf(peerDepsMap, pkg)) {
      activePeerDepsMap[key] = peers
    }
    let circularData = isCircularPeer(activePeerDepsMap, pkg)
    while (circularData.isCircular) {
      for (const [key, peers] of peersOf(activePeerDepsMap, pkg)) {
        delete peers[circularData.offendingPackage]
        if (key !== pkg && Object.keys(peers).length === 0) {
          delete activePeerDepsMap[key]
        }
      }
      circularData = isCircularPeer(activePeerDepsMap, pkg)
    }
  }

  // peer deps are fetched several times per run, so only report each package once
  const reported = (options.peerDependenciesFailed ??= new Set())
  const unreported = failed.filter(pkg => !reported.has(pkg))
  if (unreported.length > 0) {
    for (const pkg of unreported) {
      reported.add(pkg)
    }
    const preview = unreported.slice(0, 5).join(', ')
    const more = unreported.length > 5 ? ` (and ${unreported.length - 5} more)` : ''
    print(
      options,
      `\nCould not determine the peer dependencies of ${preview}${more}. Incompatible updates of these packages will not be ignored. Run with --verbose for details.`,
      'warn',
    )
  }

  await options.cacher?.save()
  options.cacher?.log(true)

  // outside the cache so dist-tags are re-resolved every run
  return resolveDistTagsInPeerDependencies(activePeerDepsMap, options)
}

export default getPeerDependenciesFromRegistry
