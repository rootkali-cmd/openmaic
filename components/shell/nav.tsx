'use client';

/**
 * Global navigation model for the Darsak shell — the single source of truth
 * for the sidebar. Items map to routes that exist today; everything else is
 * honestly marked as coming soon rather than linked to a dead end.
 */
import {
  BookOpen,
  FlaskConical,
  MessageSquare,
  PenLine,
  Search,
  Target,
  Trophy,
  type LucideIcon,
} from 'lucide-react';

export interface ShellNavItem {
  key: string;
  icon: LucideIcon;
  href?: string;
  external?: boolean;
}

export const SHELL_NAV_ITEMS: ShellNavItem[] = [
  // The AI chat is the app's home. The classroom/home surface that lived at
  // `/` moved to `/classrooms` so its folders and generation tools stay
  // reachable without being the first thing a student sees.
  { key: 'courses', icon: MessageSquare, href: '/' },
  { key: 'classrooms', icon: BookOpen, href: '/classrooms' },
  { key: 'board', icon: PenLine, href: '/whiteboard' },
  { key: 'search', icon: Search, href: '/search' },
  { key: 'plans', icon: Target, href: '/plans' },
  { key: 'tests', icon: FlaskConical, href: '/tests' },
  { key: 'leaderboard', icon: Trophy, href: '/leaderboard' },
];

/** Highlights the nav item whose route prefix matches the pathname. */
export function activeNavKey(pathname: string | null): string | null {
  if (!pathname) return null;
  const exact = SHELL_NAV_ITEMS.find((item) => !item.external && item.href === pathname);
  if (exact) return exact.key;
  const prefix = SHELL_NAV_ITEMS.find(
    (item) =>
      !item.external && item.href && item.href !== '/' && pathname.startsWith(`${item.href}/`),
  );
  return prefix?.key ?? null;
}
