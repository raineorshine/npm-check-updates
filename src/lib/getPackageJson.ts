import fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { type PackageFile } from '../types/PackageFile.ts'
import exists from './exists.ts'

const require = createRequire(import.meta.url)

/** Finds an installed package: its folder and the contents of its package.json. */
export async function findInstalledPackage(
  packageName: string,
  {
    pkgFile,
  }: {
    /** Specify the package file location to add to the node_modules search paths. Needed in workspaces/deep mode. */
    pkgFile?: string
  } = {},
): Promise<{ dir: string; packageJson: PackageFile } | null> {
  const requirePaths = require.resolve.paths(packageName) || []
  const pkgFileNodeModules = pkgFile ? [path.join(path.dirname(pkgFile), 'node_modules')] : []
  const localNodeModules = [path.join(process.cwd(), 'node_modules')]
  const nodeModulePaths = [...pkgFileNodeModules, ...localNodeModules, ...requirePaths]

  for (const basePath of nodeModulePaths) {
    const dir = path.join(basePath, packageName)
    const packageJsonPath = path.join(dir, 'package.json')
    if (await exists(packageJsonPath)) {
      try {
        const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'))
        return { dir, packageJson }
      } catch (e) {}
    }
  }

  return null
}

/** Gets the package.json contents of an installed package. */
async function getPackageJson(
  packageName: string,
  options: {
    /** Specify the package file location to add to the node_modules search paths. Needed in workspaces/deep mode. */
    pkgFile?: string
  } = {},
): Promise<PackageFile | null> {
  return (await findInstalledPackage(packageName, options))?.packageJson ?? null
}

export default getPackageJson
