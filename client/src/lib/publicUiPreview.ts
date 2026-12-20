// Defined by the dev-only Vite plugin; literal false in production builds.
declare const __PUBLIC_UI_PREVIEW__: boolean;
export const isPublicUiPreview = import.meta.env.DEV && __PUBLIC_UI_PREVIEW__;
