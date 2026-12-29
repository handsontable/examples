// What a Next.js build needs, beyond its rewritten HTML, to load every file from
// `/d/:id/` and `/embed/:id/` instead of the site root.

import { injectedScriptTag, insertInjectedTag } from "@handsontable/demo-runtime/inject-html";

export const NEXT_FRAMEWORKS: ReadonlySet<string> = new Set(["next.js", "next-shadcn.js"]);

const WEBPACK_RUNTIME_TAG = /<script\b[^<>]*\ssrc="_next\/static\/chunks\/webpack-/i;

/** Webpack's public path, equal to the start of the served `src` attributes: it compares the
 *  two to find a chunk already loading. An accessor, because the Pages Router reassigns it.
 *  Webpack skips the callback unless the entry's chunk id is unknown to it. */
const PUBLIC_PATH_SOURCE =
  `(self.webpackChunk_N_E=self.webpackChunk_N_E||[]).push([["demo-public-path"],{},function(r){` +
  `Object.defineProperty(r,"p",{get:function(){return"_next/"},set:function(){}})}]);`;

/** Part of the document and not a patch of the runtime file, because scripts are cached
 *  as immutable. `html` already has its root-absolute refs made relative. */
export function injectWebpackPublicPath(framework: string, html: string): string {
  if (!NEXT_FRAMEWORKS.has(framework) || !WEBPACK_RUNTIME_TAG.test(html)) return html;
  return insertInjectedTag(html, injectedScriptTag(PUBLIC_PATH_SOURCE));
}

/** Whether a built file is a script or stylesheet that may name files by a root-absolute path. */
export function mayNameRootFiles(framework: string, path: string): boolean {
  return NEXT_FRAMEWORKS.has(framework) && /^_next\/static\/.*\.(?:js|css)$/.test(path);
}

const CSS_ROOT_REF = /(url\(\s*["']?)\/(?!\/)/gi;
/** Not after a host, a path or a `${…}`, where the slash does not start the URL. */
const JS_MEDIA_REF = /(?<![\w.$\-}/])\/(?=_next\/static\/media\/)/g;

/** Points root-absolute stylesheet refs, and image and font paths in scripts, at the demo's own root. */
export function anchorRootFiles(path: string, text: string, base: string): string {
  return path.endsWith(".css")
    ? text.replace(CSS_ROOT_REF, (_match, before: string) => before + base)
    : text.replace(JS_MEDIA_REF, () => base);
}
