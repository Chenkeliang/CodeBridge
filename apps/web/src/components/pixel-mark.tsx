/** CodeBridge folded-link symbol shared by the navigation and conversation surfaces. */
export function PixelMark({ className = "size-4" }: { className?: string }) {
  return <svg aria-hidden="true" className={className} fill="currentColor" viewBox="0 0 32 32">
    <path d="M16 1 22 4.5 8 12.5v8l8 4.5v5L3 22.5V8.5z"/>
    <path d="M25 6l5 3-14 8v5l-5-3v-5z"/>
    <path d="M29 13v9l-10 6v-6l5-3v-3z"/>
  </svg>;
}

export function PixelWordmark({ className = "font-brand text-sm" }: { className?: string }) {
  return <span className={className}>CodeBridge</span>;
}
