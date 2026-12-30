import * as v from 'valibot'
import { type Index } from './IndexType.ts'
import { type VersionSpec } from './VersionSpec.ts'

const packageMap = v.record(v.string(), v.string())

// either { package: spec } or pnpm's grouped form, { entries: { package: spec }, ...settings }
const catalog = v.union([packageMap, v.looseObject({ entries: packageMap })])

const catalogFields = {
  catalog: v.optional(catalog),
  catalogs: v.fallback(v.optional(v.record(v.string(), catalog)), undefined),
}

export const CatalogsConfig = v.object({
  ...catalogFields,
  // Support catalogs nested under a `workspaces` key (e.g. workspaces.catalog, workspaces.catalogs)
  workspaces: v.fallback(v.optional(v.union([v.array(v.string()), v.looseObject(catalogFields)])), undefined),
})

export type CatalogsConfig = v.InferOutput<typeof CatalogsConfig>

export type Catalog = v.InferOutput<typeof catalog>

/**
 * Returns a catalog's packages and their path within the catalog. pnpm also accepts a grouped form, e.g.
 * `{ unused: 'prune', entries: { react: '^19.0.0' } }`. As in pnpm, `entries` only means that when it is a
 * map, since `entries` is also a package name.
 */
export const getCatalogEntries = (catalog: Catalog): { entriesPath: string[]; entries: Index<VersionSpec> } =>
  // an empty named catalog is read as null
  typeof catalog?.entries === 'object'
    ? { entriesPath: ['entries'], entries: catalog.entries }
    : { entriesPath: [], entries: catalog as Index<VersionSpec> }

/** Parses and validates an unknown value against the catalogs config schema. */
export const parseCatalogsConfig = (data: unknown): CatalogsConfig => v.parse(CatalogsConfig, data)
