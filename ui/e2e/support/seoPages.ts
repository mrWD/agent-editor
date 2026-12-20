import { expect, type Locator } from '@playwright/test';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unique, type App } from './app';
import { Preview } from './previewPage';
import { APP_FILE } from './project';

/**
 * The "sites" the SEO tests look at, served by servers inside the tests. Three kinds, as sites
 * come: one whose server sends its pages whole, the way server rendering does; one that sends a
 * shell and builds the page in the browser; and one that serves a file of the task as it is.
 */

/**
 * A page that arrives whole. A build plugin marked where some of its tags were written, as one
 * does in development. It has five things wrong with it, on purpose: a title that is too short,
 * no description, no viewport, a heading that skips a level, and a picture nobody described.
 */
export const WHOLE_PAGE = `<!doctype html>
<html lang="en">
<head data-source="${APP_FILE}:3:1">
<meta charset="utf-8">
<title data-source="${APP_FILE}:5:3">Tea shop</title>
<link rel="canonical" href="/tea">
<meta property="og:title" content="Green tea from Uji">
<meta property="og:description" content="Loose leaf green tea.">
<meta property="og:image" content="/tea.png">
</head>
<body>
<h1>Green tea</h1>
<p>Picked in May on the slopes above the river.</p>
<h3>Cups</h3>
<img src="/leaf.png" width="40" height="40" data-source="src/limits/config.ts:1:14">
<a href="/cups">Cups and pots</a>
</body>
</html>
`;

/**
 * A page with two pictures nobody described, and a title too short to say much: three findings,
 * two of them about an element that can be pointed at on the page, one about the page as a whole.
 */
export const PICTURES_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tea shop</title>
<meta name="description" content="Loose leaf green tea, picked in May on the slopes above the river.">
<link rel="canonical" href="/pictures">
<meta property="og:title" content="Green tea from Uji">
<meta property="og:description" content="Loose leaf green tea.">
<meta property="og:image" content="/tea.png">
</head>
<body style="margin: 16px">
<h1>Green tea</h1>
<img src="/leaf.png" width="64" height="40" style="display: block">
<p>Picked in May on the slopes above the river.</p>
<img src="/tea.png" width="64" height="40" style="display: block; margin-left: 40px">
</body>
</html>
`;

/** The whole page as a server sends it that leaves no trace of where its tags were written. */
export const BARE_PAGE = WHOLE_PAGE.replace(/ data-source="[^"]*"/g, '');

/**
 * Where the bare page was written, as a task of an app made with Vite has it: the head in
 * index.html, the rest in components. The title is written once, the picture in two files, and
 * the heading "Cups" in none: the page has it from somewhere the code does not say. A test says
 * the title too, and is no page.
 */
export const TEA_FILES: Record<string, string> = {
  'index.html':
    '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="utf-8" />\n  </head>\n  <body>\n    <div id="root"></div>\n    <script type="module" src="/src/main.tsx"></script>\n  </body>\n</html>\n',
  'src/pages/Tea.tsx': [
    "import { useEffect } from 'react';",
    '',
    'export function Tea({ cups }: { cups: string }) {',
    '  useEffect(() => {',
    "    document.title = 'Tea shop';",
    '  }, []);',
    '  return (',
    '    <main>',
    '      <h1>Green tea</h1>',
    '      <p>Picked in May on the slopes above the river.</p>',
    '      <h3>{cups}</h3>',
    '      <img src="/leaf.png" width={40} height={40} />',
    '    </main>',
    '  );',
    '}',
    '',
  ].join('\n'),
  'src/pages/Gallery.tsx': 'export const Gallery = () => <img src="/leaf.png" alt="" />;\n',
  'src/pages/Tea.test.tsx': "expect(document.title).toBe('Tea shop');\n",
};

/** What the whole page says of itself once its five faults are mended, for a base or a later load. */
export const mended = (page: string) =>
  page
    .replace('Tea shop', 'Green tea from Uji, loose leaf')
    .replace(
      '<link rel="canonical"',
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n<link rel="canonical"',
    )
    .replace(
      '<link rel="canonical"',
      '<meta name="description" content="Loose leaf green tea, picked in May.">\n<link rel="canonical"',
    )
    .replace('<h3>Cups</h3>', '<h2>Cups</h2>')
    .replace('<img src="/leaf.png"', '<img src="/leaf.png" alt="A tea leaf"');

/**
 * What a site that lives in the browser sends for every address: a shell, and the script that
 * builds the page. The script asks its service first, as such a site does, then writes the title,
 * the tags of the head, the text and the links. `?hide=1` makes it tell robots to stay out, which
 * the server did not say.
 */
export const BUILT_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Shop</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="index, follow">
</head>
<body>
<div id="root">Loading</div>
<script>
  fetch('/api/page').then(function (answer) { return answer.json(); }).then(function (page) {
    document.title = page.title;
    var add = function (parent, tag, attrs, text) {
      var el = document.createElement(tag);
      for (var name in attrs) el.setAttribute(name, attrs[name]);
      if (text) el.textContent = text;
      parent.appendChild(el);
      return el;
    };
    add(document.head, 'meta', { name: 'description', content: page.description });
    add(document.head, 'link', { rel: 'canonical', href: '/tea' });
    if (new URLSearchParams(location.search).get('hide')) {
      document.querySelector('meta[name="robots"]').setAttribute('content', 'noindex');
    }
    var root = document.getElementById('root');
    root.textContent = '';
    add(root, 'h1', {}, page.heading);
    add(root, 'p', {}, page.text);
    add(root, 'a', { href: '/cups' }, 'Cups and pots');
    root.appendChild(document.createTextNode(' '));
    // A "link" that only a script makes work: nothing in it says where it leads.
    add(root, 'a', { id: 'cart' }, 'Your cart').addEventListener('click', function () { location.hash = 'cart'; });
    add(root, 'p', { hidden: '' }, 'Kept from the reader');
  });
</script>
</body>
</html>
`;

/** What the service of the built page answers its script with. */
const BUILT_ANSWER = {
  title: 'Green tea from Uji, loose leaf',
  description: 'Loose leaf green tea, picked in May.',
  heading: 'Green tea',
  text: 'Picked in May on the slopes above the river.',
};

/** A static page, as it lies in the project: nothing in it runs. */
export const FILE_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>About the tea shop of Uji</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Who we are and where the tea comes from.">
<link rel="canonical" href="/about.html">
<meta property="og:title" content="About the tea shop">
<meta property="og:description" content="Who we are.">
<meta property="og:image" content="/tea.png">
</head>
<body>
<h1>About</h1>
<p>We sell tea that was picked this year.</p>
<img
  src="/leaf.png"
  width="40">
</body>
</html>
`;

/** The smallest PNG there is: what the sites send for their pictures. */
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

/** What a site answers one request with: a page, or `null` for "no such page". */
export type Page = string | null | { status: number; headers?: Record<string, string>; body?: string };

export type Site = {
  server: Server;
  /** The address as a dev server prints it: `localhost:PORT`. */
  address: string;
  port: number;
  /** The paths that were asked for, in order, each with the name the reader gave itself. */
  asked: { path: string; agent: string }[];
  close: () => Promise<void>;
};

/**
 * Starts a site on a free port. `pageAt` says what stands at a path (with what follows the
 * question mark); the pictures, the page the others link to and the service of the built page are
 * answered for every site.
 */
export async function startSite(pageAt: (path: string, request: IncomingMessage) => Page): Promise<Site> {
  const asked: Site['asked'] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? '/';
    asked.push({ path, agent: String(request.headers['user-agent'] ?? '') });
    if (path === '/tea.png' || path === '/leaf.png') {
      response.writeHead(200, { 'content-type': 'image/png' }).end(PIXEL);
      return;
    }
    if (path === '/api/page') {
      // A service takes a moment: the page is not built until it has answered.
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(BUILT_ANSWER));
      }, 150);
      return;
    }
    const page = path === '/cups' ? '<!doctype html><title>Cups</title><h1>Cups</h1>' : pageAt(path, request);
    if (page === null) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('No such page');
    } else if (typeof page === 'string') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(page);
    } else {
      response
        .writeHead(page.status, { 'content-type': 'text/html; charset=utf-8', ...page.headers })
        .end(page.body ?? '');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    address: `localhost:${port}`,
    port,
    asked,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** The SEO check on screen: its button among the tools, and the list the button opens. */
export class Seo {
  constructor(readonly preview: Preview) {}

  /** The button among the tools of the Preview. Its number is that of the findings of the page on show. */
  get button(): Locator {
    return this.preview.view.getByRole('group', { name: 'Tools' }).getByRole('button', { name: /^SEO/ });
  }

  /** The number on the button. */
  get count(): Locator {
    return this.button.locator('.count');
  }

  get panel(): Locator {
    return this.preview.view.getByRole('region', { name: 'SEO of the page' });
  }

  /** The line that names what was found. */
  get headline(): Locator {
    return this.panel.getByRole('heading', { level: 2 });
  }

  /** What was read, and what the server answered. */
  get read(): Locator {
    return this.panel.getByRole('status', { name: 'What was read' });
  }

  /** The comparison with the base, in a line. */
  get against(): Locator {
    return this.panel.getByRole('status', { name: 'Against the base', exact: true });
  }

  /** The findings under one heading: "Findings", "New with this task", "As before". */
  list(name: string): Locator {
    return this.panel.getByRole('list', { name, exact: true }).getByRole('listitem');
  }

  /** One finding, by a piece of what it says. */
  finding(text: string | RegExp): Locator {
    return this.panel.getByRole('listitem').filter({ hasText: text });
  }

  /** "As rendered" and "Without JavaScript". */
  mode(name: 'As rendered' | 'Without JavaScript'): Locator {
    return this.panel
      .getByRole('group', { name: 'How the page is looked at' })
      .getByRole('button', { name: new RegExp(`^${name}`) });
  }

  /** How much of the page's text the HTML has. */
  get share(): Locator {
    return this.panel.getByRole('status', { name: 'How much of the text is in the HTML' });
  }

  /** "Mark the findings on the page", in the head of the list. */
  get marking(): Locator {
    return this.panel.getByRole('checkbox', { name: 'Mark the findings on the page' });
  }

  /** What the page's script drew in a frame for the finding numbered `n`: the box on its element. */
  box(frame: string, n: number): Locator {
    return this.preview.pageIn(frame).locator(`[data-ae-preview] [data-seo-box="${n}"]`);
  }

  /** The number of a finding on the page of a frame, which picks the finding when pressed. */
  number(frame: string, n: number): Locator {
    return this.preview.pageIn(frame).getByRole('button', { name: `SEO finding ${n}`, exact: true });
  }

  /** The top right corner of a frame, where the numbers of what is about the page as a whole stand. */
  corner(frame: string): Locator {
    return this.preview.pageIn(frame).locator('[data-ae-preview] [data-seo-corner]');
  }

  /** What is kept for the pages of the project, opened. */
  async openKept(): Promise<Locator> {
    const kept = this.panel.locator('details.seo-kept');
    if ((await kept.getAttribute('open')) === null) await kept.locator('summary').click();
    return kept;
  }
}

/**
 * A task with the Preview open on a page of a site. `shows` is something the page reads once it
 * stands, to wait for. Returns the Preview, the SEO check and the task.
 */
export async function openSeo(
  app: App,
  folder: string,
  address: string,
  shows: string,
): Promise<{ preview: Preview; seo: Seo; taskId: string }> {
  await app.openHome();
  const taskId = await app.createTask({ text: unique('Describe the limiter'), folder });
  await app.showView('Preview');
  const preview = new Preview(app);
  await preview.show(address);
  // The first page comes through a relay that is started for it; on a busy machine that takes a moment.
  await expect(preview.pageIn('Phone 320').getByText(shows).first()).toBeVisible({ timeout: 20_000 });
  return { preview, seo: new Seo(preview), taskId };
}
