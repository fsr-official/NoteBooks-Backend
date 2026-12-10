import "server-only";

import { ApiFailure } from "./errors";
import { getMdxRuntimeConfig } from "./feature-flags";
import { getRedisClient } from "./redis";
import { sha256 } from "./content";
import {
  CACHE_TTL_SECONDS as CACHE_TTL_SECONDS_VALUES,
  PUBLICATION_LIMITS,
  UPSTREAM_LIMIT_BYTES,
  UPSTREAM_TIMEOUT_MS,
} from "@/lib/limits";
import { COMMIT_PATTERN, SHA256_PATTERN } from "@/lib/patterns";
import type {
  ChapterBundleManifest,
  ChapterBundleDocument,
  ChapterBundleManifestEntry,
  ChapterBundleV3,
  ChapterSourceShas,
} from "./types";

const REPOSITORY = "fsr-official/NoteBooks-Developers";
const CACHE_TTL_SECONDS = CACHE_TTL_SECONDS_VALUES.chapterBundle;
const MAX_MANIFEST_BYTES = UPSTREAM_LIMIT_BYTES.chapterManifest;
const MAX_BUNDLE_BYTES = UPSTREAM_LIMIT_BYTES.chapterBundle;
const MAX_JSON_DEPTH = PUBLICATION_LIMITS.chapterJsonDepth;
const MAX_CHAPTER_ID_LENGTH = PUBLICATION_LIMITS.chapterIdLength;
const CHAPTER_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => key in value)
    && Object.keys(value).every((key) => allowed.has(key));
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isSectionId(value: unknown): value is string {
  return typeof value === "string" && /^\d+\.\d+(?:\.\d+)?$/.test(value);
}

function isOutlineId(value: unknown): value is string {
  return typeof value === "string"
    && (value === "chapter-overview"
      || /^SECTION-\d+$/.test(value)
      || isSectionId(value));
}

function isSectionIdArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isSectionId);
}

function isSourceShas(value: unknown): value is ChapterSourceShas {
  return isRecord(value)
    && hasKeys(value, ["glossary", "notes", "cnotes"])
    && Object.values(value).every((sha) => typeof sha === "string" && SHA256_PATTERN.test(sha));
}

function sourceShasMatch(left: ChapterSourceShas, right: ChapterSourceShas): boolean {
  return left.glossary === right.glossary
    && left.notes === right.notes
    && left.cnotes === right.cnotes;
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function isInlineNode(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.type)) return false;
  switch (value.type) {
    case "text":
    case "inlineCode":
    case "mathInline":
      return hasKeys(value, ["type", "value"]) && isString(value.value);
    case "emphasis":
    case "strong":
      return hasKeys(value, ["type", "children"])
        && Array.isArray(value.children)
        && value.children.every(isInlineNode);
    case "link":
      return hasKeys(value, ["type", "href", "children"], ["title"])
        && isString(value.href)
        && (value.title === undefined || isString(value.title))
        && Array.isArray(value.children)
        && value.children.every(isInlineNode);
    case "glossaryRef":
      return hasKeys(value, ["type", "termId", "children"])
        && isNonEmptyString(value.termId)
        && Array.isArray(value.children)
        && value.children.every(isInlineNode);
    default:
      return false;
  }
}

function isBlockNodeArray(value: unknown): value is Array<Record<string, unknown>> {
  return Array.isArray(value) && value.every(isBlockNode);
}

function isBlockNode(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !isString(value.type)) return false;
  switch (value.type) {
    case "paragraph":
    case "tableCell":
      return hasKeys(value, ["type", "children"])
        && Array.isArray(value.children)
        && value.children.every(isInlineNode);
    case "heading":
      return hasKeys(value, ["type", "depth", "children"], ["id"])
        && Number.isInteger(value.depth)
        && Number(value.depth) >= 1
        && Number(value.depth) <= 6
        && (value.id === undefined || value.id === "chapter-overview" || isSectionId(value.id))
        && Array.isArray(value.children)
        && value.children.every(isInlineNode);
    case "list":
      return hasKeys(value, ["type", "ordered", "children"], ["start"])
        && typeof value.ordered === "boolean"
        && (value.start === undefined || (Number.isInteger(value.start) && Number(value.start) > 0))
        && isBlockNodeArray(value.children);
    case "listItem":
    case "blockquote":
      return hasKeys(value, ["type", "children"]) && isBlockNodeArray(value.children);
    case "tableRow":
      return hasKeys(value, ["type", "children"])
        && Array.isArray(value.children)
        && value.children.every(isTableCellNode);
    case "table":
      return hasKeys(value, ["type", "align", "children"])
        && Array.isArray(value.align)
        && value.align.every((alignment) => (
          alignment === null || alignment === "left" || alignment === "center" || alignment === "right"
        ))
        && Array.isArray(value.children)
        && value.children.every(isTableRowNode);
    case "thematicBreak":
      return hasKeys(value, ["type"]);
    case "codeBlock":
      return hasKeys(value, ["type", "value"], ["lang"])
        && isString(value.value)
        && (value.lang === undefined || isString(value.lang));
    case "mathBlock":
      return hasKeys(value, ["type", "value"]) && isString(value.value);
    case "image":
      return hasKeys(value, ["type", "src", "alt"], ["title"])
        && isString(value.src)
        && isString(value.alt)
        && (value.title === undefined || isString(value.title));
    case "component":
      return isComponentNode(value);
    default:
      return false;
  }
}

function isTableCellNode(value: unknown): boolean {
  return isRecord(value)
    && value.type === "tableCell"
    && hasKeys(value, ["type", "children"])
    && Array.isArray(value.children)
    && value.children.every(isInlineNode);
}

function isTableRowNode(value: unknown): boolean {
  return isRecord(value)
    && value.type === "tableRow"
    && hasKeys(value, ["type", "children"])
    && Array.isArray(value.children)
    && value.children.every(isTableCellNode);
}

function isComponentNode(value: Record<string, unknown>): boolean {
  if (!hasKeys(value, ["type", "name", "props"], ["children"])
    || (value.children !== undefined && !isBlockNodeArray(value.children))
    || !isRecord(value.props)
    || value.props.name !== value.name) return false;

  const props = value.props;
  switch (value.name) {
    case "Callout":
      return hasKeys(props, ["name", "type"])
        && ["example", "important", "note", "tip", "warning"].includes(String(props.type));
    case "Example":
      return hasKeys(props, ["name", "id", "from", "concepts", "title", "question", "answer"])
        && isNonEmptyString(props.id)
        && isSectionIdArray(props.from)
        && isSectionIdArray(props.concepts)
        && isString(props.title)
        && isBlockNodeArray(props.question)
        && isBlockNodeArray(props.answer);
    case "Diagram":
      return hasKeys(props, ["name", "id", "kind"], ["title"])
        && isNonEmptyString(props.id)
        && ["mermaid", "tikz"].includes(String(props.kind))
        && (props.title === undefined || isString(props.title));
    case "Desmos":
      return hasKeys(props, ["name", "id", "kind", "data"])
        && isNonEmptyString(props.id)
        && ["2d", "3d"].includes(String(props.kind))
        && isJsonValue(props.data);
    default:
      return false;
  }
}

function isChapterVisualNode(value: unknown): boolean {
  if (!isRecord(value)
    || !hasKeys(value, ["type", "name", "props"])
    || value.type !== "component"
    || !isRecord(value.props)
    || value.props.name !== value.name) return false;

  if (value.name === "Diagram") {
    return hasKeys(value.props, ["name", "id", "kind"], ["title"])
      && isNonEmptyString(value.props.id)
      && ["mermaid", "tikz"].includes(String(value.props.kind))
      && (value.props.title === undefined || isString(value.props.title));
  }
  if (value.name === "Desmos") {
    return hasKeys(value.props, ["name", "id", "kind", "data"])
      && isNonEmptyString(value.props.id)
      && ["2d", "3d"].includes(String(value.props.kind))
      && isJsonValue(value.props.data);
  }
  return false;
}

type Glossary = ChapterBundleV3["glossary"];

function isGlossary(value: unknown): value is Glossary {
  return isRecord(value) && Object.values(value).every((entry) => isRecord(entry)
    && hasKeys(entry, ["term", "definition", "aliases", "common"])
    && isString(entry.term)
    && isString(entry.definition)
    && isStringArray(entry.aliases)
    && typeof entry.common === "boolean");
}

function glossaryMatchesAreValid(
  refs: unknown,
  text: string,
  glossary: Glossary,
): refs is Array<{ start: number; end: number; termId: string }> {
  if (!Array.isArray(refs)) return false;
  let previousEnd = 0;
  return refs.every((ref) => {
    if (!isRecord(ref)
      || !hasKeys(ref, ["start", "end", "termId"])
      || !Number.isInteger(ref.start)
      || !Number.isInteger(ref.end)
      || Number(ref.start) < previousEnd
      || Number(ref.end) <= Number(ref.start)
      || Number(ref.end) > text.length
      || typeof ref.termId !== "string"
      || !isRecord(glossary[ref.termId])
      || glossary[ref.termId].common !== false) return false;
    const matched = text.slice(Number(ref.start), Number(ref.end)).toLowerCase();
    const entry = glossary[ref.termId];
    const canonical = String(entry.term).replace(/\s*\([^)]*\)/, "").trim().toLowerCase();
    if (matched !== canonical
      && !(entry.aliases as string[]).some((alias) => alias.toLowerCase() === matched)) return false;
    previousEnd = Number(ref.end);
    return true;
  });
}

function glossaryRefsInNodesAreValid(nodes: Array<Record<string, unknown>>, glossary: Glossary): boolean {
  const inlineAreValid = (inline: unknown[]): boolean => inline.every((node) => {
    if (!isRecord(node)) return false;
    if (node.type === "glossaryRef") {
      const entry = typeof node.termId === "string" ? glossary[node.termId] : undefined;
      return isRecord(entry) && entry.common === false;
    }
    if (node.type === "emphasis" || node.type === "strong" || node.type === "link") {
      return Array.isArray(node.children) && inlineAreValid(node.children);
    }
    return true;
  });
  return nodes.every((node) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      return Array.isArray(node.children) && inlineAreValid(node.children);
    }
    if (node.type === "component") {
      if (node.name === "Example" && isRecord(node.props)) {
        return glossaryRefsInNodesAreValid(node.props.question as Array<Record<string, unknown>>, glossary)
          && glossaryRefsInNodesAreValid(node.props.answer as Array<Record<string, unknown>>, glossary);
      }
      return node.children === undefined
        || (Array.isArray(node.children) && glossaryRefsInNodesAreValid(node.children, glossary));
    }
    if (node.type === "table") {
      return Array.isArray(node.children) && node.children.every((row) => (
        isRecord(row) && Array.isArray(row.children) && row.children.every((cell) => (
          isRecord(cell) && Array.isArray(cell.children) && inlineAreValid(cell.children)
        ))
      ));
    }
    if ("children" in node) {
      return Array.isArray(node.children) && glossaryRefsInNodesAreValid(node.children, glossary);
    }
    return true;
  });
}

function isFact(value: unknown, glossary: Glossary): boolean {
  if (!isRecord(value)
    || !hasKeys(value, ["sectionId", "brief", "points", "visuals", "glossaryRefs"])
    || !isSectionId(value.sectionId)
    || !isString(value.brief)
    || !isStringArray(value.points)
    || !Array.isArray(value.visuals)
    || !value.visuals.every(isChapterVisualNode)) return false;
  const refs = value.glossaryRefs;
  if (!isRecord(refs)
    || !hasKeys(refs, ["brief", "points"])
    || !glossaryMatchesAreValid(refs.brief, value.brief, glossary)
    || !Array.isArray(refs.points)
    || refs.points.length !== value.points.length) return false;
  const points = value.points as string[];
  return refs.points.every((pointRefs, index) => (
    glossaryMatchesAreValid(pointRefs, points[index], glossary)
  ));
}

function isChapterBundle(value: unknown): value is ChapterBundleV3 {
  if (!isRecord(value) || !hasKeys(value, [
    "schemaVersion", "id", "title", "rendererVersion", "sourceShas", "outline",
    "notes", "facts", "examples", "glossary", "diagrams", "desmos",
  ])) return false;
  if (value.schemaVersion !== 3
    || typeof value.id !== "string"
    || !CHAPTER_ID_PATTERN.test(value.id)
    || !isNonEmptyString(value.title)
    || !isNonEmptyString(value.rendererVersion)
    || !isSourceShas(value.sourceShas)
    || !isRecord(value.notes)
    || !hasKeys(value.notes, ["tree"])
    || !isBlockNodeArray(value.notes.tree)
    || !Array.isArray(value.outline)
    || !Array.isArray(value.facts)
    || !Array.isArray(value.examples)
    || !isGlossary(value.glossary)
    || !Array.isArray(value.diagrams)
    || !Array.isArray(value.desmos)) return false;

  const glossary = value.glossary;
  const outlineValid = value.outline.every((entry) => isRecord(entry)
    && hasKeys(entry, ["id", "title", "importance", "brief"])
    && isOutlineId(entry.id)
    && isString(entry.title)
    && Number.isInteger(entry.importance)
    && Number(entry.importance) >= 0
    && Number(entry.importance) <= 3
    && isString(entry.brief));
  const factsValid = value.facts.every((fact) => isFact(fact, glossary));
  const examplesValid = value.examples.every((example) => isRecord(example)
    && hasKeys(example, ["id", "from", "concepts", "title", "question", "answer"])
    && isNonEmptyString(example.id)
    && isSectionIdArray(example.from)
    && isSectionIdArray(example.concepts)
    && isString(example.title)
    && isBlockNodeArray(example.question)
    && isBlockNodeArray(example.answer));
  const diagramsValid = value.diagrams.every((diagram) => isRecord(diagram)
    && hasKeys(diagram, ["id", "kind", "source"], ["title"])
    && isNonEmptyString(diagram.id)
    && ["mermaid", "tikz"].includes(String(diagram.kind))
    && isString(diagram.source)
    && (diagram.title === undefined || isString(diagram.title)));
  const desmosValid = value.desmos.every((block) => isRecord(block)
    && hasKeys(block, ["id", "kind", "data"])
    && isNonEmptyString(block.id)
    && ["2d", "3d"].includes(String(block.kind))
    && isJsonValue(block.data));

  return outlineValid
    && factsValid
    && examplesValid
    && diagramsValid
    && desmosValid
    && glossaryRefsInNodesAreValid(value.notes.tree, glossary);
}

function parseManifest(value: unknown): ChapterBundleManifest {
  if (!isRecord(value)
    || !hasKeys(value, ["schemaVersion", "rendererVersion", "chapters"])
    || value.schemaVersion !== 3
    || !isNonEmptyString(value.rendererVersion)
    || !Array.isArray(value.chapters)) {
    throw upstreamInvalid("The chapter manifest is invalid.");
  }

  const ids = new Set<string>();
  const chapters: ChapterBundleManifestEntry[] = [];
  for (const candidate of value.chapters) {
    if (!isRecord(candidate)
      || !hasKeys(candidate, ["id", "title", "bundle", "sourceShas"])
      || typeof candidate.id !== "string"
      || candidate.id.length > MAX_CHAPTER_ID_LENGTH
      || !CHAPTER_ID_PATTERN.test(candidate.id)
      || ids.has(candidate.id)
      || !isNonEmptyString(candidate.title)
      || candidate.bundle !== `${candidate.id}.json`
      || !isSourceShas(candidate.sourceShas)) {
      throw upstreamInvalid("The chapter manifest is invalid.");
    }
    ids.add(candidate.id);
    chapters.push(candidate as unknown as ChapterBundleManifestEntry);
  }
  return {
    schemaVersion: 3,
    rendererVersion: value.rendererVersion,
    chapters,
  };
}

function upstreamInvalid(message: string): ApiFailure {
  return new ApiFailure(502, "UPSTREAM_UNVERIFIED", message);
}

function assertWellFormedUnicode(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw upstreamInvalid("Upstream JSON is not canonicalizable.");
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw upstreamInvalid("Upstream JSON is not canonicalizable.");
    }
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw upstreamInvalid("Upstream JSON is not canonicalizable.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => {
        assertWellFormedUnicode(key);
        return `${JSON.stringify(key)}:${canonicalJson(value[key])}`;
      });
    return `{${entries.join(",")}}`;
  }
  throw upstreamInvalid("Upstream JSON is not canonicalizable.");
}

function hasAcceptableJsonDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  if (Array.isArray(value)) return value.every((child) => hasAcceptableJsonDepth(child, depth + 1));
  if (isRecord(value)) {
    return Object.values(value).every((child) => hasAcceptableJsonDepth(child, depth + 1));
  }
  return true;
}

function parseJson(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const value = JSON.parse(text) as unknown;
    if (!hasAcceptableJsonDepth(value)) {
      throw upstreamInvalid("The pinned Developers repository returned overly nested JSON.");
    }
    return value;
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw upstreamInvalid("The pinned Developers repository returned invalid JSON.");
  }
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The chapter bundle exceeds the supported size.");
  }
  if (!response.body) throw upstreamInvalid("The pinned Developers repository returned an empty response.");

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel();
        throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The chapter bundle exceeds the supported size.");
      }
      chunks.push(value);
    }
  } catch (error) {
    try {
      await reader.cancel();
    } catch {
      // The upstream stream is already unavailable.
    }
    if (error instanceof ApiFailure) throw error;
    throw upstreamInvalid("The pinned Developers repository returned an invalid response.");
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function pinnedCommitSha(): Promise<string> {
  const commitSha = (await getMdxRuntimeConfig()).mdxCommitSha;
  if (!commitSha || !COMMIT_PATTERN.test(commitSha)) {
    throw new ApiFailure(503, "SERVICE_UNAVAILABLE", "The pinned chapter repository is not configured.");
  }
  return commitSha;
}

function cacheKey(kind: "manifest" | "bundle", commitSha: string, id?: string): string {
  return kind === "manifest"
    ? `notebooks:backend:api:v1:chapter-bundles:manifest:${commitSha}`
    : `notebooks:backend:api:v1:chapter-bundles:${commitSha}:${id}`;
}

async function readCache<T>(key: string, parse: (value: unknown) => T): Promise<T | null> {
  try {
    const cached = await getRedisClient().get<unknown>(key);
    if (typeof cached !== "string" || cached.length > MAX_BUNDLE_BYTES * 2) return null;
    return parse(JSON.parse(cached) as unknown);
  } catch {
    return null;
  }
}

async function writeCache(key: string, value: unknown): Promise<void> {
  try {
    await getRedisClient().set(key, JSON.stringify(value), { ex: CACHE_TTL_SECONDS });
  } catch {
    // Verified immutable data remains usable if caching is unavailable.
  }
}

function parseCachedManifest(value: unknown): ChapterBundleManifest {
  return parseManifest(value);
}

function validateDocument(
  value: unknown,
  id: string,
  commitSha: string,
  manifest: ChapterBundleManifest,
  entry: ChapterBundleManifestEntry,
): ChapterBundleDocument {
  if (!isRecord(value)
    || !hasKeys(value, ["id", "sourceRevision", "manifestSha256", "manifestEntry", "bundleSha256", "bundle"])
    || value.id !== id
    || value.sourceRevision !== commitSha
    || !isRecord(value.manifestEntry)
    || !isChapterBundle(value.bundle)) {
    throw upstreamInvalid("The chapter bundle document is invalid.");
  }
  const expectedManifestSha256 = sha256(new TextEncoder().encode(canonicalJson(entry)));
  const expectedBundleSha256 = sha256(new TextEncoder().encode(canonicalJson(value.bundle)));
  if (value.manifestSha256 !== expectedManifestSha256
    || value.bundleSha256 !== expectedBundleSha256
    || canonicalJson(value.manifestEntry) !== canonicalJson(entry)
    || value.bundle.id !== id
    || value.bundle.title !== entry.title
    || value.bundle.rendererVersion !== manifest.rendererVersion
    || !sourceShasMatch(value.bundle.sourceShas, entry.sourceShas)) {
    throw upstreamInvalid("The chapter bundle does not match its pinned manifest.");
  }
  const document = value as unknown as ChapterBundleDocument;
  if (new TextEncoder().encode(JSON.stringify(document)).byteLength > MAX_BUNDLE_BYTES) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The chapter bundle exceeds the supported size.");
  }
  return document;
}

async function fetchPinnedJson(commitSha: string, path: string, maxBytes: number): Promise<unknown> {
  const url = `https://raw.githubusercontent.com/${REPOSITORY}/${commitSha}/${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "NoteBooks-Backend-v1",
      },
      redirect: "error",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS.content),
    });
  } catch {
    throw upstreamInvalid("The pinned Developers repository could not be reached.");
  }
  if (!response.ok) throw upstreamInvalid("The pinned Developers repository returned an invalid response.");
  return parseJson(await readBoundedBody(response, maxBytes));
}

async function getManifest(commitSha: string): Promise<ChapterBundleManifest> {
  const key = cacheKey("manifest", commitSha);
  const cached = await readCache(key, parseCachedManifest);
  if (cached) return cached;

  const manifest = parseManifest(
    await fetchPinnedJson(commitSha, "build/manifest.json", MAX_MANIFEST_BYTES),
  );
  await writeCache(key, manifest);
  return manifest;
}

export async function getChapterBundleDocument(id: string): Promise<ChapterBundleDocument> {
  if (id.length > MAX_CHAPTER_ID_LENGTH || !CHAPTER_ID_PATTERN.test(id)) {
    throw new ApiFailure(400, "BAD_REQUEST", "The chapter identifier is invalid.");
  }

  const commitSha = await pinnedCommitSha();
  const manifest = await getManifest(commitSha);
  const entry = manifest.chapters.find((chapter) => chapter.id === id);
  if (!entry) throw new ApiFailure(404, "NOT_FOUND", "The requested chapter bundle was not found.");

  const key = cacheKey("bundle", commitSha, id);
  const cached = await readCache(key, (value) => validateDocument(value, id, commitSha, manifest, entry));
  if (cached) return cached;

  const rawBundle = await fetchPinnedJson(commitSha, `build/${entry.bundle}`, MAX_BUNDLE_BYTES);
  if (!isChapterBundle(rawBundle)) throw upstreamInvalid("The pinned chapter bundle does not match schema version 3.");
  if (rawBundle.id !== entry.id
    || rawBundle.title !== entry.title
    || rawBundle.rendererVersion !== manifest.rendererVersion
    || !sourceShasMatch(rawBundle.sourceShas, entry.sourceShas)) {
    throw upstreamInvalid("The pinned chapter bundle does not match its manifest entry.");
  }

  const manifestSha256 = sha256(new TextEncoder().encode(canonicalJson(entry)));
  const bundleSha256 = sha256(new TextEncoder().encode(canonicalJson(rawBundle)));
  const document = validateDocument({
    id,
    sourceRevision: commitSha,
    manifestSha256,
    manifestEntry: entry,
    bundleSha256,
    bundle: rawBundle,
  }, id, commitSha, manifest, entry);
  await writeCache(key, document);
  return document;
}
