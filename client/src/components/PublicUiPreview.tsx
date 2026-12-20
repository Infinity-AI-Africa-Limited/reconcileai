import { Link } from "wouter";

export function PublicUiPreviewBanner() {
  return (
    <aside role="status" className="relative z-[60] border-b border-amber-300 bg-amber-50 px-6 py-3 text-center text-sm text-amber-950">
      <strong>Public UI preview — signed out.</strong>{" "}
      Authentication, guest sessions, backend data, reconciliation and connectors are unavailable.
      No real session is checked.
    </aside>
  );
}

export function PublicUiPreviewUnavailable() {
  return (
    <main className="mx-auto max-w-2xl px-6 py-16">
      <h1 className="text-2xl font-semibold">This page needs the application backend</h1>
      <p className="my-4 text-gray-600">
        This isolated preview supports public information pages only. It cannot sign you in,
        access tenant data, process uploads or run integrations.
      </p>
      <Link href="/" className="text-blue-800 underline">Return to the public home page</Link>
    </main>
  );
}
