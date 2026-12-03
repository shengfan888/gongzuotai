'use client';

import { useEffect, useRef, useState } from 'react';

type SectionLink = { id: string; title: string };
type PageSectionsProps = { rootSelector?: string; rootElement?: HTMLElement | null };

const panelSelector = '.sf-test-panel[id][data-section-title]';

function visiblePanel(panel: HTMLElement) {
  if (panel.closest('[hidden], [aria-hidden="true"], [inert]') || !panel.getClientRects().length) return false;
  const visibility = window.getComputedStyle(panel).visibility;
  return visibility !== 'hidden' && visibility !== 'collapse';
}

/** Mount inside the page container. The observer reads headings only; it never loads data. */
export function PageSections({ rootSelector = '.sf-work-page', rootElement }: PageSectionsProps) {
  const navRef = useRef<HTMLElement>(null);
  const [sections, setSections] = useState<SectionLink[]>([]);

  useEffect(() => {
    let frame: number | undefined;
    let disposed = false;
    const findRoot = () => rootElement || navRef.current?.closest<HTMLElement>(rootSelector) || document.querySelector<HTMLElement>(rootSelector);

    const collect = () => {
      frame = undefined;
      if (disposed) return;
      const root = findRoot();
      const seen = new Set<string>();
      const next: SectionLink[] = [];
      for (const panel of root?.querySelectorAll<HTMLElement>(panelSelector) || []) {
        const title = panel.dataset.sectionTitle?.trim();
        if (!title || seen.has(panel.id) || !visiblePanel(panel)) continue;
        // Nested cards are reached through their containing section, keeping this navigation concise.
        const parentPanel = panel.parentElement?.closest<HTMLElement>(panelSelector);
        if (parentPanel && root?.contains(parentPanel) && visiblePanel(parentPanel)) continue;
        seen.add(panel.id);
        next.push({ id: panel.id, title });
      }
      setSections(previous => previous.length === next.length && previous.every((section, index) => section.id === next[index].id && section.title === next[index].title) ? previous : next);
    };

    const schedule = () => {
      if (!disposed && frame === undefined) frame = window.requestAnimationFrame(collect);
    };
    const observer = new MutationObserver(records => {
      // Rendering this navigation must not schedule another observation cycle.
      if (records.some(record => !navRef.current?.contains(record.target))) schedule();
    });
    const observedRoot = findRoot() || document.body;
    observer.observe(observedRoot, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['id', 'data-section-title', 'class', 'style', 'hidden', 'aria-hidden', 'inert', 'open'],
    });
    observedRoot.addEventListener('toggle', schedule, true);
    window.addEventListener('resize', schedule);
    collect();
    return () => {
      disposed = true;
      observer.disconnect();
      observedRoot.removeEventListener('toggle', schedule, true);
      window.removeEventListener('resize', schedule);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [rootElement, rootSelector]);

  return <nav ref={navRef} className="sf-page-sections" aria-label="本页分区" hidden={!sections.length}>
    <strong>本页分区</strong>
    <div className="sf-section-links">{sections.map(section => <a key={section.id} className="btn" href={`#${encodeURIComponent(section.id)}`}>{section.title}</a>)}</div>
  </nav>;
}
