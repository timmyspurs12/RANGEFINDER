/* eslint-disable react-refresh/only-export-components -- the initials helper
   is cohesive with the avatar icons it serves; splitting it would scatter the
   icon language across files. */
// Shared SVG icon set (Phase D restructure). The repository has no icon
// dependency (package.json audited: only react/react-dom/hono/devvit), so a
// small local set keeps the icon language consistent — Lucide-style 24px
// geometry, uniform stroke width, currentColor, no emoji or Unicode symbols.
// Every icon is decorative-by-default; accessible labels live on the
// controls that render them (aria-label / visually hidden text).

type IconProps = {
  /** Rendered size in px (default 20). */
  size?: number | undefined;
  /** Extra classes for sizing/colour hooks. */
  className?: string | undefined;
  /** Accessible name when the icon stands alone; omit inside labelled controls. */
  label?: string | undefined;
};

const base = (size: number | undefined, className: string | undefined, label: string | undefined) => ({
  width: size ?? 20,
  height: size ?? 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.8,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className,
  'aria-hidden': label === undefined ? (true as const) : undefined,
  role: label === undefined ? undefined : ('img' as const),
  'aria-label': label,
});

/** Daily challenge — precision crosshair. */
export const CrosshairIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <circle cx="12" cy="12" r="7" />
    <circle cx="12" cy="12" r="2.6" />
    <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
  </svg>
);

/** Result — verified reading. */
export const ShieldCheckIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6l7-3z" />
    <path d="M9.2 12.1l2 2 3.6-4" />
  </svg>
);

/** Leaderboard — the standings. */
export const StarIcon = ({ size, className, label, filled }: IconProps & { filled?: boolean }) => (
  <svg {...base(size, className, label)} fill={filled ? 'currentColor' : 'none'}>
    <path d="M12 3.6l2.5 5.1 5.6.8-4 3.9.9 5.6-5-2.6-5 2.6.9-5.6-4-3.9 5.6-.8L12 3.6z" />
  </svg>
);

/** Leaderboard action. */
export const TrophyIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M8 4h8v5a4 4 0 01-8 0V4z" />
    <path d="M8 5H5a3 3 0 003 4M16 5h3a3 3 0 01-3 4" />
    <path d="M12 13v3M9 20h6M10 16h4l.6 4h-5.2l.6-4z" />
  </svg>
);

/** First place. */
export const CrownIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)} fill="currentColor" stroke="none">
    <path d="M4 8.5l4 3 4-6 4 6 4-3-1.6 9H5.6L4 8.5z" />
  </svg>
);

/** Unresolved / generic player. */
export const UserCircleIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <circle cx="12" cy="12" r="9" />
    <circle cx="12" cy="10" r="3.2" />
    <path d="M5.8 18.4c1.3-2.4 3.6-3.6 6.2-3.6s4.9 1.2 6.2 3.6" />
  </svg>
);

/** Close. */
export const CloseIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);

/** Retry. */
export const RetryIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M3.5 12a8.5 8.5 0 1114.9 5.6" />
    <path d="M18.5 21v-4h-4" />
  </svg>
);

/** Challenge stage — the play glyph. */
export const PlayIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)} fill="currentColor" stroke="none">
    <path d="M8.5 5.8a1 1 0 011.52-.86l9.2 5.7a1.1 1.1 0 010 1.9l-9.2 5.7a1 1 0 01-1.52-.86V5.8z" />
  </svg>
);

/** Collapsible explainer affordance. */
export const InfoIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 11v5" />
    <path d="M12 7.6h.01" />
  </svg>
);

/** Caught verdict. */
export const CheckIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M4.5 12.5l5 5L19.5 7" />
  </svg>
);

/** Missed verdict. */
export const AlertIcon = ({ size, className, label }: IconProps) => (
  <svg {...base(size, className, label)}>
    <path d="M12 3.8L21.2 20H2.8L12 3.8z" />
    <path d="M12 10v4.2" />
    <path d="M12 17.2h.01" />
  </svg>
);

/** Extracts up-to-two leading alphanumerics for an initials avatar. */
export function initialsFor(name: string): string {
  const clean = name.replace(/^u\//, '').replace(/[^a-zA-Z0-9]/g, '');
  return (clean.slice(0, 2) || '??').toUpperCase();
}
