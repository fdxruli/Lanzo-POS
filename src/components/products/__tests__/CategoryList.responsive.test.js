import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const readSource = (relativeUrl) => readFileSync(new URL(relativeUrl, import.meta.url), 'utf8');

const categoryListSource = readSource('../CategoryList.jsx');
const categoryListStyles = readSource('../CategoryList.css');
const productsPageSource = readSource('../../../pages/ProductsPage.jsx');
const productsPageStyles = readSource('../../../pages/ProductsPage.css');

describe('category responsive layout contracts', () => {
  it('keeps the semantic table header in table flow and aligns its color marker inside a flex row', () => {
    expect(categoryListSource).toMatch(
      /<th scope="row" className="category-admin-name-cell">\s*<div className="category-admin-name-content">/
    );
    expect(categoryListStyles).toMatch(/\.category-admin-name-content\s*\{[^}]*display:\s*flex;/);
    expect(categoryListStyles).not.toMatch(/\.category-admin-name-cell\s*\{[^}]*display:\s*flex;/);
  });

  it('bounds only the active Categories tab above the mobile navbar', () => {
    expect(productsPageSource).toContain(
      "activeTab === 'categories' ? ' products-workspace--categories' : ''"
    );

    const mobileRuleIndex = productsPageStyles.indexOf('@media (max-width: 1023px)');
    expect(mobileRuleIndex).toBeGreaterThanOrEqual(0);
    const desktopStyles = productsPageStyles.slice(0, mobileRuleIndex);
    const mobileStyles = productsPageStyles.slice(mobileRuleIndex);

    expect(mobileStyles).toContain('.app-layout:has(.page-container > .ui-page > .products-workspace--categories)');
    expect(mobileStyles).toContain('.content-wrapper:has(.page-container > .ui-page > .products-workspace--categories)');
    expect(mobileStyles).toContain('min-height: 100dvh;');
    expect(mobileStyles).toContain('overflow-y: auto;');
    expect(mobileStyles).toContain('margin-bottom: calc(var(--mobile-bottom-nav-height) + var(--safe-area-bottom));');
    expect(mobileStyles).toContain('scroll-padding-bottom: var(--spacing-lg);');
    expect(mobileStyles).toContain('padding-bottom: var(--spacing-lg);');
    expect(mobileStyles).not.toContain('var(--mobile-navigation-clearance)');
    expect(desktopStyles).not.toMatch(/mobile-bottom-nav-height|safe-area-bottom|scroll-padding-bottom/);
    expect(productsPageStyles).not.toContain('.category-modal');
  });
});
