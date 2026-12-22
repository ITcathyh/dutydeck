import type { ReactNode, Ref } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import { Button, Input } from '../ui/primitives';

type MasterDetailLayoutProps = {
  rootRef?: Ref<HTMLDivElement>;
  beforeHeader?: ReactNode;
  title: string;
  description: string;
  headerAction: ReactNode;
  notice?: ReactNode;
  search: { value: string; onChange(value: string): void; placeholder: string };
  filters?: ReactNode;
  list: ReactNode;
  hasSelection: boolean;
  contentClassName: string;
  backLabel: string;
  onBack(): void;
  emptyState: ReactNode;
  children: ReactNode;
};

export function MasterDetailLayout({
  rootRef, beforeHeader, title, description, headerAction, notice, search, filters, list,
  hasSelection, contentClassName, backLabel, onBack, emptyState, children
}: MasterDetailLayoutProps) {
  return (
    <div ref={rootRef} className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-canvas">
      {beforeHeader}
      <header className="flex shrink-0 items-center justify-between border-b border-subtle bg-surface px-4 py-3 sm:px-6">
        <div>
          <h1 className="text-heading font-semibold text-primary">{title}</h1>
          <p className="mt-0.5 text-caption text-subtle">{description}</p>
        </div>
        {headerAction}
      </header>
      {notice}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <aside className={`flex w-full flex-col border-r border-subtle bg-surface md:w-80 lg:w-96 ${hasSelection ? 'hidden md:flex' : 'flex'}`}>
          <div className={filters ? 'space-y-2 border-b border-subtle p-3' : 'border-b border-subtle p-3'}>
            <div className="relative">
              <Input
                value={search.value}
                onChange={event => search.onChange(event.target.value)}
                placeholder={search.placeholder}
                className="pl-8 text-caption"
              />
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-subtle" />
            </div>
            {filters}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">{list}</div>
        </aside>

        <main className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-canvas p-4 sm:p-6 ${hasSelection ? 'flex' : 'hidden md:flex md:items-center md:justify-center'}`}>
          {hasSelection ? (
            <div className={contentClassName}>
              <div className="md:hidden">
                <Button variant="ghost" size="sm" onClick={onBack}>
                  <ArrowLeft size={14} className="mr-1" />
                  {backLabel}
                </Button>
              </div>
              {children}
            </div>
          ) : emptyState}
        </main>
      </div>
    </div>
  );
}
