import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const tabId = (section) => `caja-tab-${section}`;
const panelId = (section) => `caja-section-${section}`;

const CajaSectionTabs = ({ sections = [], activeSection, onChange }) => {
  const tabRefs = useRef({});
  const tabsContainerRef = useRef(null);
  const sectionLayoutKey = sections.map(({ id, label }) => `${id}:${label}`).join('|');
  const [overflowEdges, setOverflowEdges] = useState({ start: false, end: false });

  const updateOverflowEdges = useCallback(() => {
    const container = tabsContainerRef.current;
    if (!container) return;

    const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
    const nextEdges = {
      start: maxScroll > 1 && container.scrollLeft > 1,
      end: maxScroll > 1 && container.scrollLeft < maxScroll - 1
    };
    setOverflowEdges((current) => (
      current.start === nextEdges.start && current.end === nextEdges.end
        ? current
        : nextEdges
    ));
  }, []);

  const scrollActiveTabIntoView = useCallback(() => {
    const container = tabsContainerRef.current;
    const activeTab = tabRefs.current[activeSection];
    if (!container || !activeTab) return;

    const containerRect = container.getBoundingClientRect();
    const visibleLeft = containerRect.left + container.clientLeft + 16;
    const visibleRight = containerRect.left + container.clientLeft + container.clientWidth - 16;
    const tabRect = activeTab.getBoundingClientRect();
    let nextScrollLeft = container.scrollLeft;

    if (tabRect.left < visibleLeft) {
      nextScrollLeft -= visibleLeft - tabRect.left;
    } else if (tabRect.right > visibleRight) {
      nextScrollLeft += tabRect.right - visibleRight;
    }

    const maxScroll = Math.max(0, container.scrollWidth - container.clientWidth);
    container.scrollLeft = Math.min(maxScroll, Math.max(0, nextScrollLeft));
    updateOverflowEdges();
  }, [activeSection, updateOverflowEdges]);

  useLayoutEffect(() => {
    scrollActiveTabIntoView();
  }, [scrollActiveTabIntoView, sectionLayoutKey]);

  useLayoutEffect(() => {
    const container = tabsContainerRef.current;
    if (!container) return undefined;

    const handleLayoutChange = () => {
      scrollActiveTabIntoView();
      updateOverflowEdges();
    };
    container.addEventListener('scroll', updateOverflowEdges, { passive: true });
    window.addEventListener('resize', handleLayoutChange);

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(handleLayoutChange)
      : null;
    resizeObserver?.observe(container);
    Object.values(tabRefs.current).forEach((tab) => {
      if (tab) resizeObserver?.observe(tab);
    });
    updateOverflowEdges();

    return () => {
      container.removeEventListener('scroll', updateOverflowEdges);
      window.removeEventListener('resize', handleLayoutChange);
      resizeObserver?.disconnect();
    };
  }, [sectionLayoutKey, scrollActiveTabIntoView, updateOverflowEdges]);

  const focusTab = (section) => {
    tabRefs.current[section]?.focus();
  };

  const handleKeyDown = (event, index) => {
    if (!sections.length) return;

    let nextIndex = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (index + 1) % sections.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (index - 1 + sections.length) % sections.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = sections.length - 1;
    }

    if (nextIndex === null) return;

    event.preventDefault();
    const nextSection = sections[nextIndex].id;
    onChange(nextSection);
    focusTab(nextSection);
  };

  return (
    <nav
      className="caja-section-navigation"
      aria-label="Secciones de Caja"
      data-overflow-start={overflowEdges.start ? 'true' : undefined}
      data-overflow-end={overflowEdges.end ? 'true' : undefined}
    >
      <div
        ref={tabsContainerRef}
        className="tabs-container caja-section-tabs"
        role="tablist"
        aria-label="Secciones de Caja"
      >
        {sections.map((section, index) => {
          const isActive = activeSection === section.id;
          return (
            <button
              key={section.id}
              ref={(element) => { tabRefs.current[section.id] = element; }}
              type="button"
              id={tabId(section.id)}
              role="tab"
              aria-selected={isActive}
              aria-controls={panelId(section.id)}
              tabIndex={isActive ? 0 : -1}
              className={`tab-btn caja-section-tab${isActive ? ' active' : ''}`}
              onClick={() => onChange(section.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              {section.label}
            </button>
          );
        })}
      </div>
    </nav>
  );
};

export { panelId, tabId };
export default CajaSectionTabs;
