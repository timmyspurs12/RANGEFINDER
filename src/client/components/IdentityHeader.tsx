import type React from 'react';
import { initialsFor, UserCircleIcon } from './icons';

type IdentityHeaderProps = {
  /** Resolved public username (no u/ prefix) or null when unknown/unresolved. */
  name: string | null | undefined;
  /** True when the viewer is signed in to Reddit. */
  loggedIn: boolean;
  /** Right-side slot: submission-status / participants chip (or nothing). */
  chip?: React.ReactNode | undefined;
};

/**
 * Phase D — the compact player identity header from the reference designs:
 * initials avatar (orange ring; generic user glyph when unresolved), a warm
 * "Hello, u/name" greeting and a right-aligned status chip. Identity comes
 * from the server (resolved server-side, never an ID); without a name the
 * header stays honest — a generic player glyph, never a fabricated username.
 */
export const IdentityHeader = ({ name, loggedIn, chip }: IdentityHeaderProps) => {
  const initials = name ? initialsFor(name) : null;
  return (
    <div className="rf-id">
      <span className={`rf-id-avatar${initials ? '' : ' is-generic'}`} aria-hidden="true">
        {initials ?? <UserCircleIcon size={22} />}
      </span>
      <span className="rf-id-hello">
        Hello,{' '}
        <b>{name ? `u/${name}` : loggedIn ? 'player' : 'guest'}</b>
      </span>
      {chip ? <span className="rf-id-chip-slot">{chip}</span> : null}
    </div>
  );
};
