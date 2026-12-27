/** The open paper silhouette remains legible on both the masthead and the compact rail. */
export function PaperMark() {
  return <svg className="nfc-paper-mark" width="41" height="38" viewBox="0 0 50 44" fill="currentColor" aria-hidden="true">
    <circle cx="41.5" cy="8.7" r="4.5" fill="var(--paper-hot)" />
    <path d="M12.6 18.5 23.8 3 24 23.1zM25.6 3l11 15.4-11 4.7zM1 15.5l21.1 8.9-9.8 4.2zM48.9 15.4 37.4 29.3H15.5z" />
    <path d="M7 33c3.6 1.6 6.7.8 10.2.1 4.9-1.2 7.2 1.2 11.7.9 4.2-.3 7.3-2.2 13.6-.4-3.4.2-5.1.7-8.1 1.9-6.1 2.4-10.4-.5-14.8.1-4.7.6-8.1 1.2-12.6-2.6ZM15 39c6.3-2.2 12.2.6 17.1-.4C26 42 20.9 38.5 15 39Z" />
  </svg>;
}
