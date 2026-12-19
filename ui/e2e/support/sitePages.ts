import { expect, type Locator } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unique, type App } from './app';
import type { Page as Answered } from './seoPages';

/**
 * The "sites" the tests of Checks walk through, as the functions that say what stands at each
 * address (see `startSite` in `seoPages`), and the two lists of Checks on screen: "Indexing" and
 * "AI search". Every site is served by a server inside the test; another server inside the test
 * stands for "another site", and no real one is ever asked.
 */

const html = (title: string, head: string, body: string) =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${title}</title>
${head}
</head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>
`;

const links = (to: string[]) => to.map((path) => `<a href="${path}">${path}</a>`).join('\n');
const text = (body: string): Answered => ({
  status: 200,
  headers: { 'content-type': 'text/plain; charset=utf-8' },
  body,
});
const xml = (body: string): Answered => ({ status: 200, headers: { 'content-type': 'application/xml' }, body });
const redirect = (status: number, to: string): Answered => ({ status, headers: { location: to } });

/** The robots.txt of the shop. Its third line is one robots skip. */
export const SHOP_ROBOTS =
  'User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n\nSitemap: https://shop.example/sitemap.xml\n';

const sitemap = (paths: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths
    .map((path) => `<url><loc>https://shop.example${path}</loc></url>`)
    .join('\n')}\n</urlset>\n`;

/**
 * A shop with something of every kind wrong with it: a link that leads nowhere, a page of the
 * sitemap that robots.txt closes and one that keeps itself out of the index, a redirect "for now"
 * between two ways of writing one address, a page that answers 200 and says it is not found, and
 * a page of the sitemap nothing links to. `more` adds links to its first page.
 */
export const shop =
  (more: string[] = []) =>
  (path: string): Answered => {
    switch (path) {
      case '/robots.txt':
        return text(SHOP_ROBOTS);
      case '/sitemap.xml':
        return xml(sitemap(['/', '/tea', '/private/notes', '/hidden', '/lonely']));
      case '/':
        return html('Tea shop', '', links(['/tea', '/Tea', '/gone', '/soft', '/hidden', '/private/notes', ...more]));
      case '/tea':
        return html('Green tea', '<link rel="canonical" href="https://shop.example/tea">', '<p>Loose leaf.</p>');
      case '/Tea':
        return redirect(302, '/tea');
      case '/soft':
        return html('Page not found', '', '<p>Sorry.</p>');
      case '/hidden':
        return html('Hidden', '<meta name="robots" content="noindex">', '<p>Kept out.</p>');
      case '/private/notes':
        return html('Notes', '', '<p>Ours.</p>');
      case '/lonely':
        return html('Lonely', '', '<p>Nobody links here.</p>');
      default:
        return null;
    }
  };

/** A small site as its base branch has it, and `after`, the same site with what a task did to it. */
export const before = (path: string): Answered => {
  switch (path) {
    case '/':
      return html('Shop', '', links(['/tea', '/old', '/broken', '/missing']));
    case '/tea':
      return html('Tea', '', '<p>Green.</p>');
    case '/old':
      return redirect(301, '/tea');
    case '/sitemap.xml':
      return xml(sitemap(['/', '/tea']));
    default:
      return null;
  }
};

export const after = (path: string): Answered => {
  switch (path) {
    case '/':
      return html('Shop', '', links(['/tea', '/old', '/new', '/missing']));
    case '/old':
      return redirect(302, '/tea');
    case '/new':
      return html('New', '', '<p>Just added.</p>');
    default:
      return before(path);
  }
};

/** A page written to be quoted, but for its author: nobody says who wrote it. */
export const BREWING = html(
  'How to brew green tea',
  `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"How to brew green tea","datePublished":"2026-05-01"}</script>`,
  `<p><time datetime="2026-05-01">1 May 2026</time></p>
<h2>How hot should the water be?</h2>
<p>Between 70 and 80 degrees. Hotter water makes the tea bitter, as <a href="https://tea.example/study">a study</a> found.</p>
<ul><li>Warm the pot.</li><li>Add 5 grams of leaves.</li></ul>
<a href="/tea">Tea</a>`,
);

/** The llms.txt of the tea site: as the format asks, with one link that leads nowhere. */
export const TEA_LLMS =
  '# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Pages\n\n- [Brewing](/brewing): how to brew\n- [Lost](/lost.md)\n';

/**
 * A site that lets every crawler in by its robots.txt but one, and whose firewall turns another
 * away at the door. `robots` and `llms` say what stands at those two addresses.
 */
export const teaSite =
  (options: { robots?: string; llms?: string | null } = {}) =>
  (path: string, agent: string): Answered => {
    const robots = options.robots ?? 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n';
    const llms = options.llms === undefined ? TEA_LLMS : options.llms;
    switch (path) {
      case '/robots.txt':
        return text(robots);
      case '/llms.txt':
        return llms === null ? null : text(llms);
      case '/':
      case '/brewing':
      case '/tea':
        // The firewall knows this one by its name.
        if (agent.includes('PerplexityBot')) return { status: 403, body: 'Forbidden' };
        if (path === '/') return html('Tea shop', '', links(['/brewing', '/tea']));
        return path === '/brewing' ? BREWING : html('Green tea', '', '<p>Loose leaf.</p>');
      default:
        return null;
    }
  };

/** Another site, for the links that lead off the task's own: it notes every question it is asked. */
export type OtherSite = { server: Server; address: string; asked: string[]; close: () => Promise<void> };

export async function startOtherSite(): Promise<OtherSite> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    response.writeHead(request.url === '/there' ? 200 : 404, { 'content-type': 'text/html' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    address: `localhost:${port}`,
    asked,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/**
 * A site with no end that takes its time over every page: each page links to the next. A walk
 * through it is still going when a test presses "Stop".
 */
export async function startSlowSite(wait: number): Promise<OtherSite> {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? '/';
    asked.push(`${request.method} ${path}`);
    const n = Number(path.replace('/p/', '')) || 0;
    const known = path === '/' || path.startsWith('/p/');
    setTimeout(() => {
      response
        .writeHead(known ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
        .end(known ? html(`Page ${n}`, '', links([`/p/${n + 1}`])) : '');
    }, wait);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    address: `localhost:${port}`,
    asked,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** What Checks shows of the site a task serves: the two rows on the left, and the list in the middle. */
export class SiteChecks {
  constructor(readonly app: App) {}

  /** The rows "Indexing" and "AI search", under the lines of "Done when": they count for nothing by themselves. */
  get group(): Locator {
    return this.app.page.getByRole('region', { name: 'Not counted · looked at when you ask' });
  }

  row(name: 'Indexing' | 'AI search'): Locator {
    return this.group.getByRole('button', { name: new RegExp(`^${name}`) });
  }

  /** The list in the middle. */
  panel(name: 'Indexing' | 'AI search'): Locator {
    return this.app.page.getByRole('region', { name, exact: true });
  }

  /** The line above the list that names what it is, with its button. */
  get head(): Locator {
    return this.app.page.locator('.center .diff-head');
  }

  /** The findings under one heading: "Findings", "New with this task", "As before". */
  list(panel: Locator, name: string): Locator {
    return panel.getByRole('list', { name, exact: true }).getByRole('listitem');
  }

  /** A row of a table by the address or the name it begins with. */
  tableRow(panel: Locator, name: string): Locator {
    const named = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
    return panel.getByRole('row').filter({ has: this.app.page.getByRole('rowheader', { name: named }) });
  }

  /** A fold beside the page of "AI search" ("llms.txt", "Better with this task"), opened. */
  async openFold(panel: Locator, name: string): Promise<Locator> {
    const fold = panel.locator('.ai-fold details', {
      has: this.app.page.locator('summary', { hasText: new RegExp(`^.?${name}`) }),
    });
    if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
    return fold;
  }

  /** What is kept for the walk or the look, opened. */
  async openKept(panel: Locator): Promise<Locator> {
    const kept = panel.locator('details.seo-kept');
    if ((await kept.getAttribute('open')) === null) await kept.locator('summary').click();
    return kept;
  }
}

/**
 * A task with Checks open, and the site at `address` given as the one it serves. Returns the two
 * lists and the task.
 */
export async function openSiteChecks(
  app: App,
  folder: string,
  address: string | null,
): Promise<{ site: SiteChecks; taskId: string }> {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder });
  if (address !== null) await app.core.request('indexing.set', { taskId, service: address });
  await app.showView('Checks');
  const site = new SiteChecks(app);
  await expect(site.group).toBeVisible();
  return { site, taskId };
}
