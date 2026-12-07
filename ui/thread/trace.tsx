import type { ComponentProps } from 'react';
import { Collapsible } from '@chrona/web-ui';
import { ChevronRight } from 'lucide-react';

// shadcn Base UI Trace, with the shared Web Collapsible primitives and Chat styles.
export function Trace(props: ComponentProps<'div'>) {
  return <div data-slot="trace" className="chat-trace" {...props} />;
}
export function TraceLine({ status, ...props }: ComponentProps<'span'> & { status?: 'running' | 'error' }) {
  return <span data-slot="trace-line" data-status={status} className="chat-trace-line" {...props} />;
}
export function TraceCollapsible(props: ComponentProps<typeof Collapsible.Root>) {
  return <Collapsible.Root data-slot="trace-collapsible" {...props} />;
}
export function TraceCollapsibleTrigger({ children, ...props }: ComponentProps<typeof Collapsible.Trigger>) {
  return <Collapsible.Trigger data-slot="trace-collapsible-trigger" className="chat-trace-trigger" {...props}>
    {children}<ChevronRight aria-hidden="true" />
  </Collapsible.Trigger>;
}
export function TraceCollapsibleContent(props: ComponentProps<typeof Collapsible.Panel>) {
  return <Collapsible.Panel data-slot="trace-collapsible-content" {...props} />;
}
