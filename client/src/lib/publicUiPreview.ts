// Defined by vite.config.ts (false) and the dev-only preview plugin; literal
// false in production builds, where `import.meta.env.DEV` also removes it.
//
// `typeof` keeps anything that never defined it on the normal app: vitest
// defines no such global and sets DEV, so a bare read threw ReferenceError in
// every test that imported App, Home or main.tsx.
declare const __PUBLIC_UI_PREVIEW__: boolean;
export const isPublicUiPreview =
  import.meta.env.DEV && typeof __PUBLIC_UI_PREVIEW__ !== "undefined" && __PUBLIC_UI_PREVIEW__ === true;
