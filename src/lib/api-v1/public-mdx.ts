import "server-only";

import { createHash } from "node:crypto";
import { compile, run } from "@mdx-js/mdx";
import katex from "katex";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import {
  createElement,
  isValidElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import type { MDXComponents } from "mdx/types";
import { ApiFailure } from "./errors";
import {
  fetchIndexedPublicMdxSource,
  resolveIndexedPublicMdxFile,
} from "./public-reader";
import { getFeatureFlags } from "./feature-flags";

type MdxSource = {
  owner: string;
  repo: string;
  path: string;
  branch: string;
};

type MdxAstNode = {
  type?: string;
  position?: { start?: { line?: number } };
  children?: MdxAstNode[];
};

type SectionNode = PublicMdxSection & { children: SectionNode[] };
type PublicMdxSection = {
  id: string;
  number: string;
  title: string;
  level: number;
  children: PublicMdxSection[];
};
type PublicMdxSearchBlock = { sectionId: string; blockId: string; text: string };
type PublicMdxFigure = {
  id: string;
  sectionId: string | null;
  type: "mermaid" | "tikz" | "desmos" | "desmos3d";
  source: string;
};
type RenderState = {
  figures: PublicMdxFigure[];
  nextBlockNumber: number;
  nextFigureNumber: number;
  sectionIds: Set<string>;
  sectionStack: SectionNode[];
  sections: SectionNode[];
  searchIndex: PublicMdxSearchBlock[];
  source: MdxSource;
};
type MdxComponentProps = { children?: ReactNode; [key: string]: unknown };
type CompiledCacheEntry = { code: string; bytes: number };

const MAX_COMPILED_CACHE_ENTRIES = 64;
const MAX_COMPILED_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_RENDERED_HTML_BYTES = 8 * 1024 * 1024;
const compiledCache = new Map<string, CompiledCacheEntry>();
let compiledCacheBytes = 0;

export function assertRenderedHtmlSize(html: string): void {
  if (Buffer.byteLength(html) > MAX_RENDERED_HTML_BYTES) {
    throw new ApiFailure(413, "PAYLOAD_TOO_LARGE", "The rendered MDX exceeds the output size limit.");
  }
}

function rejectImports() {
  return (tree: MdxAstNode) => {
    const visit = (node: MdxAstNode): void => {
      if (node.type === "mdxjsEsm") {
        throw new Error(
          `MDX line ${node.position?.start?.line ?? "unknown"}: JavaScript imports and exports are not supported.`,
        );
      }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree);
  };
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "") || "section";
}

function currentSectionId(state: RenderState): string {
  return state.sectionStack.at(-1)?.id ?? "preamble";
}

function trackBlock(state: RenderState, children: ReactNode): string {
  state.nextBlockNumber += 1;
  const sectionId = currentSectionId(state);
  const blockId = `${sectionId}-block-${state.nextBlockNumber}`;
  const text = nodeText(children).replace(/\s+/g, " ").trim();
  if (text) state.searchIndex.push({ sectionId, blockId, text });
  return blockId;
}

function componentText(children: ReactNode): string {
  return nodeText(children).replace(/\r\n?/g, "\n").trim();
}

function rewriteSourceUrl(value: string, source: MdxSource, isImage: boolean): string {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return value;
  const [cleanPath, fragment] = value.split("#", 2);
  const segments = cleanPath.startsWith("/") ? [] : source.path.split("/").slice(0, -1);
  for (const segment of cleanPath.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return value;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  if (segments.length === 0) return value;
  const resolvedPath = segments.join("/");
  const isMedia = /\.(?:bmp|gif|ico|jpe?g|mp3|mp4|ogg|pdf|png|svg|wav|webm|webp)$/i.test(resolvedPath);
  if (isImage || isMedia) {
    const params = new URLSearchParams({
      owner: source.owner,
      repo: source.repo,
      path: resolvedPath,
    });
    return `/api/media?${params.toString()}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`;
  }
  const path = resolvedPath.split("/").map(encodeURIComponent).join("/");
  const branch = source.branch.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${encodeURIComponent(source.owner)}/${encodeURIComponent(source.repo)}/blob/${branch}/${path}${fragment ? `#${encodeURIComponent(fragment)}` : ""}`;
}

function createMdxComponents(state: RenderState): MDXComponents {
  const heading = (level: number, children: ReactNode, props: Record<string, unknown>) => {
    const title = nodeText(children).replace(/\s+/g, " ").trim() || "Untitled section";
    while (state.sectionStack.length && state.sectionStack.at(-1)!.level >= level) {
      state.sectionStack.pop();
    }
    const parent = state.sectionStack.at(-1);
    const number = parent ? `${parent.number}.${parent.children.length + 1}` : String(state.sections.length + 1);
    const baseId = slugify(title);
    let id = baseId;
    let suffix = 2;
    while (state.sectionIds.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }
    state.sectionIds.add(id);
    const section: SectionNode = { id, number, title, level, children: [] };
    if (parent) parent.children.push(section);
    else state.sections.push(section);
    state.sectionStack.push(section);
    const blockId = `${id}-heading`;
    state.searchIndex.push({ sectionId: id, blockId, text: title });
    return createElement(`h${level}`, {
      ...props,
      id,
      "data-section-id": id,
      "data-block-id": blockId,
    }, children);
  };

  const tracked = <Tag extends "p" | "ul" | "ol" | "blockquote" | "pre" | "table" | "hr">(
    tag: Tag,
    children: ReactNode,
    props: ComponentPropsWithoutRef<Tag>,
  ) => {
    const blockId = trackBlock(state, children);
    return createElement("div", {
      className: "note-block",
      "data-section-id": currentSectionId(state),
      "data-block-id": blockId,
    }, createElement(tag, props, children));
  };

  const figure = (type: PublicMdxFigure["type"], children: ReactNode) => {
    const source = componentText(children);
    const id = `figure-${++state.nextFigureNumber}`;
    const sectionId = state.sectionStack.at(-1)?.id ?? null;
    state.figures.push({ id, sectionId, type, source });
    if (type === "mermaid") {
      return createElement("div", {
        className: "obsidian-mermaid mermaid",
        "data-figure-id": id,
        "data-diagram-type": /^\s*mindmap(?:\s|$)/im.test(source) ? "mindmap" : "mermaid",
      }, source);
    }
    if (type === "tikz") {
      return createElement("div", { className: "tikz-wrapper", "data-figure-id": id },
        createElement("div", { className: "tikz-loading" }, "Rendering diagram..."),
        createElement("div", { className: "tikz-source", hidden: true }, source));
    }
    if (type === "desmos") {
      return createElement("div", { className: "obsidian-desmos", "data-figure-id": id },
        createElement("div", { className: "desmos-loading" }, "Loading Desmos graph..."),
        createElement("pre", { className: "desmos-source", hidden: true }, source));
    }
    return createElement("div", { className: "obsidian-desmos3d", "data-figure-id": id },
      createElement("div", { className: "desmos-loading" }, "Loading Desmos 3D graph..."),
      createElement("pre", { className: "desmos-source", hidden: true }, source));
  };

  return {
    h1: (props) => heading(1, props.children, props),
    h2: (props) => heading(2, props.children, props),
    h3: (props) => heading(3, props.children, props),
    h4: (props) => heading(4, props.children, props),
    h5: (props) => heading(5, props.children, props),
    h6: (props) => heading(6, props.children, props),
    p: (props) => tracked("p", props.children, props),
    ul: (props) => tracked("ul", props.children, props),
    ol: (props) => tracked("ol", props.children, props),
    blockquote: (props) => tracked("blockquote", props.children, props),
    pre: (props) => tracked("pre", props.children, props),
    table: (props) => tracked("table", props.children, props),
    hr: (props) => tracked("hr", props.children, props),
    Callout: ({ type = "note", title, children }: MdxComponentProps) => {
      const calloutType = typeof type === "string" ? type.toLowerCase().replace(/_/g, "-") : "note";
      const label = typeof title === "string"
        ? title
        : calloutType.replace(/-/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
      const normalizedType = ({
        abstract: "note",
        attention: "warning",
        caution: "warning",
        danger: "warning",
        error: "warning",
        example: "example",
        formula: "formula",
        info: "note",
        jee: "tip",
        "key-principle": "principle",
        "common-mistake": "warning",
        important: "principle",
        neet: "tip",
        note: "note",
        success: "success",
        tip: "tip",
        warning: "warning",
      } as Record<string, string>)[calloutType] ?? calloutType;
      return createElement("blockquote", { className: "callout", "data-type": normalizedType },
        createElement("span", { className: "callout-title" }, label),
        children);
    },
    InlineMath: ({ children }: MdxComponentProps) => createElement("span", {
      dangerouslySetInnerHTML: {
        __html: katex.renderToString(componentText(children), {
          throwOnError: false,
          strict: "ignore",
          output: "html",
        }),
      },
    }),
    BlockMath: ({ children }: MdxComponentProps) => createElement("div", {
      className: "math-block",
      dangerouslySetInnerHTML: {
        __html: katex.renderToString(componentText(children), {
          displayMode: true,
          throwOnError: false,
          strict: "ignore",
          output: "html",
        }),
      },
    }),
    Mermaid: ({ children }: MdxComponentProps) => figure("mermaid", children),
    TikZ: ({ children }: MdxComponentProps) => figure("tikz", children),
    Desmos: ({ children }: MdxComponentProps) => figure("desmos", children),
    Desmos3D: ({ children }: MdxComponentProps) => figure("desmos3d", children),
    a: ({ href, children, ...props }: ComponentPropsWithoutRef<"a">) => {
      const safeHref = typeof href === "string" ? rewriteSourceUrl(href, state.source, false) : undefined;
      return createElement("a", { ...props, href: safeHref }, children);
    },
    img: ({ src, alt, ...props }: ComponentPropsWithoutRef<"img">) => {
      const safeSrc = typeof src === "string" ? rewriteSourceUrl(src, state.source, true) : undefined;
      return createElement("img", { ...props, src: safeSrc, alt });
    },
  };
}

function getCachedCompiledMdx(key: string): string | null {
  const entry = compiledCache.get(key);
  if (!entry) return null;
  compiledCache.delete(key);
  compiledCache.set(key, entry);
  return entry.code;
}

function cacheCompiledMdx(key: string, code: string): void {
  const existing = compiledCache.get(key);
  if (existing) {
    compiledCacheBytes -= existing.bytes;
    compiledCache.delete(key);
  }
  const bytes = Buffer.byteLength(code);
  if (bytes > MAX_COMPILED_CACHE_BYTES) return;
  compiledCache.set(key, { code, bytes });
  compiledCacheBytes += bytes;
  while (compiledCache.size > MAX_COMPILED_CACHE_ENTRIES || compiledCacheBytes > MAX_COMPILED_CACHE_BYTES) {
    const oldestKey = compiledCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = compiledCache.get(oldestKey);
    if (oldest) compiledCacheBytes -= oldest.bytes;
    compiledCache.delete(oldestKey);
  }
}

function validateMetadata(state: RenderState): void {
  if (state.sections.length > 10_000 || state.searchIndex.length > 100_000 || state.figures.length > 10_000) {
    throw new ApiFailure(422, "VALIDATION_FAILED", "The MDX document contains too much reader metadata.");
  }
  const visit = (sections: SectionNode[]): void => {
    for (const section of sections) {
      if (
        section.id.length > 256
        || section.number.length > 32
        || section.title.length > 512
        || section.children.length > 10_000
      ) throw new ApiFailure(422, "VALIDATION_FAILED", "The MDX document contains unsupported heading metadata.");
      visit(section.children);
    }
  };
  visit(state.sections);
  for (const block of state.searchIndex) {
    if (block.sectionId.length > 256 || block.blockId.length > 256 || block.text.length > 16_384) {
      throw new ApiFailure(422, "VALIDATION_FAILED", "The MDX document contains unsupported search metadata.");
    }
  }
  for (const figure of state.figures) {
    if (
      figure.id.length > 128
      || (figure.sectionId !== null && figure.sectionId.length > 256)
      || figure.source.length > 65_536
    ) throw new ApiFailure(422, "VALIDATION_FAILED", "The MDX document contains unsupported figure metadata.");
  }
}

export async function renderPublicMdx(
  source: string,
  sourceInfo: MdxSource,
): Promise<{
  html: string;
  tree: PublicMdxSection[];
  searchIndex: PublicMdxSearchBlock[];
  figures: PublicMdxFigure[];
}> {
  const body = source.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/\r\n?/g, "\n");
  const contentHash = createHash("sha256").update(body).digest("hex");
  const cacheKey = `${sourceInfo.owner}/${sourceInfo.repo}/${sourceInfo.path}:${contentHash}`;
  let compiled = getCachedCompiledMdx(cacheKey);
  try {
    if (!compiled) {
      const result = await compile(body, {
        development: false,
        outputFormat: "function-body",
        remarkPlugins: [remarkGfm, remarkMath, rejectImports],
        rehypePlugins: [rehypeKatex],
      });
      compiled = String(result);
      cacheCompiledMdx(cacheKey, compiled);
    }
    const compiledMdx = await run(compiled, { Fragment, jsx, jsxs });
    const state: RenderState = {
      figures: [],
      nextBlockNumber: 0,
      nextFigureNumber: 0,
      sectionIds: new Set(),
      sectionStack: [],
      sections: [],
      searchIndex: [],
      source: sourceInfo,
    };
    const { renderToStaticMarkup } = await import("react-dom/server");
    const html = renderToStaticMarkup(createElement(compiledMdx.default, {
      components: createMdxComponents(state),
    }));
    assertRenderedHtmlSize(html);
    validateMetadata(state);
    return {
      html,
      tree: state.sections,
      searchIndex: state.searchIndex,
      figures: state.figures,
    };
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    throw new ApiFailure(422, "VALIDATION_FAILED", "The indexed MDX source could not be compiled.");
  }
}

function isTrustedMdxRepository(owner: string, repo: string): boolean {
  const trusted = new Set(
    (process.env.TRUSTED_MDX_REPOSITORIES ?? "")
      .split(",")
      .map((repository) => repository.trim().toLowerCase())
      .filter(Boolean),
  );
  return trusted.has(`${owner}/${repo}`.toLowerCase());
}

export async function getPublicMdx(request: Request): Promise<Response> {
  const indexed = await resolveIndexedPublicMdxFile(request);
  if (!indexed.repository.mdxStyledRendering) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  const flags = await getFeatureFlags();
  if (!flags.mdxEnabled) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  if (!isTrustedMdxRepository(indexed.owner, indexed.repo)) {
    throw new ApiFailure(403, "FORBIDDEN", "MDX rendering is not enabled for this repository.");
  }

  const source = await fetchIndexedPublicMdxSource(indexed);
  const rendered = await renderPublicMdx(source, {
    owner: indexed.owner,
    repo: indexed.repo,
    path: indexed.path,
    branch: indexed.file.branch,
  });
  const payload = {
    schemaVersion: 1,
    owner: indexed.owner,
    repo: indexed.repo,
    path: indexed.path,
    branch: indexed.file.branch,
    commitSha: indexed.file.commitSha ?? indexed.repository.commitSha,
    fileSha: indexed.file.fileSha,
    source,
    ...rendered,
  };
  const headers = new Headers({
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-File-SHA": indexed.file.fileSha,
    "X-Repository": `${indexed.owner}/${indexed.repo}`,
    "X-Repository-Branch": indexed.file.branch,
  });
  const commitSha = indexed.file.commitSha ?? indexed.repository.commitSha;
  if (commitSha) headers.set("X-Repository-Commit-SHA", commitSha.toLowerCase());
  return Response.json(payload, {
    headers,
  });
}
