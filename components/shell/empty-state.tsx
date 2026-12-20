import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

interface EmptyStateProps {
  title: string;
  description: string;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}

/**
 * The one empty state for the app shell (item 26): leaderboard, search and
 * classrooms previously each wrote their own variant of "nothing here yet"
 * with different copy. Screens pass their localized title/description and
 * an optional action; the frame, type scale and spacing stay identical.
 */
export function EmptyState({ title, description, icon, action, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        'rounded-3xl border border-white/[0.08] bg-white/[0.03] px-6 py-10 text-center',
        className,
      )}
    >
      {icon ? <div className="mx-auto mb-4 flex justify-center">{icon}</div> : null}
      <p className="text-[15px] font-bold text-white">{title}</p>
      <p className="mx-auto mt-2 max-w-sm text-[13px] leading-6 text-white/70">{description}</p>
      {action ? <div className="mt-5 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
