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

export interface ChapterSourceShas {
  glossary: string;
  notes: string;
  cnotes: string;
}

export interface ChapterBundleManifestEntry {
  id: string;
  title: string;
  bundle: string;
  sourceShas: ChapterSourceShas;
}

export interface ChapterBundleManifest {
  schemaVersion: 3;
  rendererVersion: string;
  chapters: ChapterBundleManifestEntry[];
}

export type ChapterJsonValue =
  | null
  | boolean
  | number
  | string
  | ChapterJsonValue[]
  | { [key: string]: ChapterJsonValue };

export interface ChapterGlossaryEntry {
  term: string;
  definition: string;
  aliases: string[];
  common: boolean;
}

export interface ChapterDesmosBlock {
  id: string;
  kind: DesmosKind;
  data: ChapterJsonValue;
}

export interface ChapterBundleV3 {
  schemaVersion: 3;
  id: string;
  title: string;
  rendererVersion: string;
  sourceShas: ChapterSourceShas;
  outline: Array<{
    id: string;
    title: string;
    importance: 0 | 1 | 2 | 3;
    brief: string;
  }>;
  notes: { tree: Array<Record<string, unknown>> };
  facts: Array<Record<string, unknown>>;
  examples: Array<Record<string, unknown>>;
  glossary: Record<string, ChapterGlossaryEntry>;
  diagrams: Array<Record<string, unknown>>;
  desmos: ChapterDesmosBlock[];
}

export interface ChapterBundleDocument {
  id: string;
  sourceRevision: string;
  manifestSha256: string;
  manifestEntry: ChapterBundleManifestEntry;
  bundleSha256: string;
  bundle: ChapterBundleV3;
}

export type DesmosKind = "2d" | "3d";

export interface DesmosScriptDocument {
  kind: DesmosKind;
  apiVersion: string;
  scriptSha256: string;
  script: string;
}
