import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { createMemo, type JSX } from 'solid-js';
import { fileAt, fileIn, fileOfLink } from '../core/links';

export { fileAt, fileIn, fileOfLink };

const escape = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A link that opens a file in the editor. Where it leads is kept beside the address, which the cleaning would drop. */
const fileLink = (file: { path: string; line?: number }, inside: string) => {
  const where = file.line ? `${file.path}:${file.line}` : file.path;
  const line = file.line ? ` data-line="${file.line}"` : '';
  return `<a class="file-link" href="#" data-file="${escape(file.path)}"${line} title="${escape(where)}">${inside}</a>`;
};

const marked = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // A file named in backticks becomes a link that opens it in the editor.
    codespan({ text }) {
      const file = fileIn(text.replace(/&lt;|&gt;|&amp;|&quot;/g, ''));
      const code = `<code>${text}</code>`;
      return file ? fileLink(file, code) : code;
    },
    // A link the agent wrote to a file opens it too, however the agent wrote where it is.
    link({ href, tokens }) {
      const file = fileOfLink(href);
      return file ? fileLink(file, this.parser.parseInline(tokens)) : false;
    },
  },
});

/** For the text being made safe right now: where its pictures are shown from. `null` shows none. */
let picturesThrough: ((src: string) => string) | null = null;

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  // A picture is never asked of the address the text names: it is shown through the core, or not at all.
  if (node.tagName === 'IMG') {
    const from = node.getAttribute('src') ?? '';
    if (!picturesThrough || from === '') {
      node.remove();
      return;
    }
    node.setAttribute('data-from', from);
    node.setAttribute('src', picturesThrough(from));
    node.setAttribute('loading', 'lazy');
    node.removeAttribute('width');
    node.removeAttribute('height');
    return;
  }
  if (node.tagName !== 'A') return;
  const href = node.getAttribute('href') ?? '';
  // A link out of the app opens in the browser and learns nothing about where it was clicked.
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noreferrer noopener');
  }
});

/**
 * Markdown as safe HTML. What an agent writes is not trusted: scripts, styles,
 * forms and pictures are taken out. A picture would be fetched from wherever
 * the text says, which tells that place the text was read.
 *
 * The text of an issue or a request is the user's own tracker speaking, and
 * its pictures are part of what it says. With `pictures`, each is shown from
 * the address that function gives (the core, which fetches it from the
 * tracker), never from the one the text names.
 */
export function toHtml(text: string, pictures?: (src: string) => string): string {
  const html = marked.parse(text, { async: false });
  const without = ['picture', 'video', 'audio', 'style', 'form', 'input', 'button', 'textarea', 'select'];
  picturesThrough = pictures ?? null;
  try {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: pictures ? without : ['img', ...without],
      FORBID_ATTR: ['style', 'srcset'],
    });
  } finally {
    picturesThrough = null;
  }
}

/**
 * A text in Markdown, shown as it is meant. Files it names open in the editor. With `pictures`
 * its pictures are shown too, from where that function says; one that does not come becomes a
 * link to where the text said it is.
 */
export function Markdown(props: {
  text: string;
  onFile?: (path: string, line?: number) => void;
  pictures?: (src: string) => string;
}): JSX.Element {
  const html = createMemo(() => toHtml(props.text, props.pictures));

  // A picture the core could not fetch: what stands in its place says so and links to the tracker's own.
  const onLost = (event: Event) => {
    const picture = event.target as HTMLElement;
    if (picture.tagName !== 'IMG') return;
    const from = picture.getAttribute('data-from') ?? '';
    const link = document.createElement(/^https?:/i.test(from) ? 'a' : 'span');
    link.className = 'md-lost';
    link.textContent = `Picture not shown: ${picture.getAttribute('alt') || from}`;
    if (link instanceof HTMLAnchorElement) {
      link.href = from;
      link.target = '_blank';
      link.rel = 'noreferrer noopener';
    }
    picture.replaceWith(link);
  };

  const onClick = (event: MouseEvent) => {
    const link = (event.target as HTMLElement).closest('a');
    if (!link) return;
    const file = fileAt(link);
    if (file) {
      event.preventDefault();
      props.onFile?.(file.path, file.line);
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(link.getAttribute('href') ?? '')) return;
    // Anything else would take the whole app to another address.
    event.preventDefault();
  };

  return (
    <div
      class="md"
      // The HTML comes from `toHtml`, which takes out everything that could run.
      // eslint-disable-next-line solid/no-innerhtml
      innerHTML={html()}
      onClick={onClick}
      role="presentation"
      // The loss of a picture does not rise through the page like a press does: it is caught on its way down.
      ref={(el) => el.addEventListener('error', onLost, true)}
    />
  );
}
