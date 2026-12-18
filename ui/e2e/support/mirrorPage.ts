import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * The page the Mirror tests use: the security settings of an app, laid out by the width it is
 * shown at. Narrow, the rows stand in another order than wide, so an element repeated by where it
 * stands would land on the wrong row. Each row has an Edit button that opens a small form; only a
 * wide page has "Export sign-ins" at all. The page notes in `#did` what was done to it, in order,
 * and moves to `/settings/members` without loading anew.
 */
export const mirrorPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Security settings</title>
<style>
  body { margin: 0; padding: 16px; font: 14px/1.5 system-ui, sans-serif; background: #fff; color: #1f2328; }
  section { margin: 0 0 10px; padding: 10px 12px; border: 1px solid #d0d7de; border-radius: 8px; }
  section h3 { margin: 0 0 6px; font-size: 14px; }
  form { margin-top: 8px; }
  #did { margin-top: 12px; color: #57606a; font-size: 12px; }
</style>
</head>
<body>
<h1>Security settings</h1>
<nav><a href="/settings/members" id="to-members">Members</a></nav>
<main id="rows"></main>
<p id="did"></p>
<script>
  var did = [];
  function note(text) { did.push(text); document.getElementById('did').textContent = did.join(' | '); }
  var rows = ['Password policy', 'Two-factor sign-in', 'Session length'];
  // A narrow page puts the last row first: the same rows, in another order.
  if (window.innerWidth < 600) rows = [rows[2], rows[0], rows[1]];
  var main = document.getElementById('rows');
  rows.forEach(function (title) {
    var section = document.createElement('section');
    section.innerHTML = '<h3>' + title + '</h3><button type="button">Edit</button>';
    section.querySelector('button').addEventListener('click', function () {
      note('edit ' + title);
      if (section.querySelector('form')) return;
      var form = document.createElement('form');
      form.innerHTML =
        '<label>Minimum length <input name="length" type="number" value="12"></label> ' +
        '<label><input type="checkbox" name="digit"> A digit</label> ' +
        '<button type="submit">Save</button>';
      form.querySelector('input[name=length]').addEventListener('input', function (event) { note('length ' + event.target.value); });
      form.querySelector('input[name=digit]').addEventListener('change', function (event) { note('digit ' + event.target.checked); });
      form.addEventListener('submit', function (event) { event.preventDefault(); note('saved ' + title); });
      section.appendChild(form);
    });
    main.appendChild(section);
  });
  if (window.innerWidth >= 1200) {
    var wide = document.createElement('button');
    wide.type = 'button';
    wide.textContent = 'Export sign-ins';
    wide.addEventListener('click', function () { note('export'); });
    main.appendChild(wide);
  }
  document.getElementById('to-members').addEventListener('click', function (event) {
    event.preventDefault();
    history.pushState(null, '', '/settings/members');
    note('members');
  });
  window.addEventListener('popstate', function () { note('at ' + location.pathname); });
</script>
</body>
</html>`;

/** Serves the settings page at every path, as an app with its own routes does. */
export async function startMirrorPage(): Promise<{ server: Server; address: string }> {
  const server = createServer((request, response) => {
    if ((request.url ?? '/').startsWith('/favicon')) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(mirrorPage);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, address: `localhost:${(server.address() as AddressInfo).port}` };
}
