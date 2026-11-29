export type CatalogKind = "subject" | "chapter" | "note" | "media" | "bundle";

export interface CatalogEntry {
  id: string;
  title: string;
  kind: CatalogKind;
  parentId?: string | null;
  updatedAt: string;
  contentSha256: string;
  bundleId?: string | null;
}

export interface PublicFeatureFlags {
  mdxEnabled: boolean;
  mdxStyledRendering: boolean;
  minimumClientVersion: string;
}

export interface CatalogIndex {
  revision: string;
  items: CatalogEntry[];
  flags: PublicFeatureFlags;
}

export interface GitHubSource {
  owner: string;
  repository: string;
  commitSha: string;
  path: string;
}

export interface NoteSource extends GitHubSource {
  sha256: string;
  updatedAt: string;
}

export interface BundleAsset {
  path: string;
  sha256: string;
  mediaType: string;
}

export interface BundleManifestEntry {
  entryPath: string;
  sourceSha256: string;
  bundleSha256: string;
  assets: BundleAsset[];
}

export interface BundleSource extends GitHubSource {
  sourceRevision: string;
  manifestSha256: string;
  manifestEntry: BundleManifestEntry;
  bundleSha256: string;
}

export interface MediaSource extends GitHubSource {
  sha256: string;
}
