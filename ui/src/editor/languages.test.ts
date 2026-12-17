import { describe, expect, it } from 'vitest';
import { languageOf, templateOf } from './languages';

describe('templateOf', () => {
  it('takes a template for a page when its name says so, or says nothing else', () => {
    for (const path of [
      'page.jinja',
      'page.jinja2',
      'page.j2',
      'show.erb',
      'show.html.erb',
      'a.htm.j2',
      'base.djhtml',
    ]) {
      expect(templateOf(`templates/${path}`), path).toMatchObject({ markup: true });
    }
    expect(templateOf('base.djhtml')!.engine).toBe('Django');
    expect(templateOf('SHOW.HTML.ERB')).toMatchObject({ engine: 'ERB', markup: true });
  });

  it('takes a template of something else for what it is a template of', () => {
    expect(templateOf('roles/web/site.yml.j2')).toMatchObject({
      engine: 'Jinja',
      markup: false,
      inner: { name: 'YAML' },
    });
    expect(templateOf('app/views/feed.js.erb')).toMatchObject({ markup: false, inner: { name: 'JavaScript' } });
    expect(templateOf('nginx.conf.j2')).toEqual({ engine: 'Jinja', markup: false, inner: null });
  });

  it('is nothing for a file that is no template', () => {
    for (const path of ['index.html', 'README.md', 'Dockerfile', 'j2', '.erb'])
      expect(templateOf(path), path).toBeNull();
  });
});

describe('languageOf', () => {
  it('names a template of a page by its template language, and a template of something else by that', () => {
    expect(languageOf('templates/page.html.j2').name).toBe('Jinja');
    expect(languageOf('templates/base.djhtml').name).toBe('Django');
    expect(languageOf('app/views/show.html.erb').name).toBe('ERB');
    expect(languageOf('roles/web/site.yml.j2').name).toBe('YAML');
    expect(languageOf('nginx.conf.j2').name).toBe('Jinja');
    expect(languageOf('mail.text.erb').name).toBe('Plain text');
  });

  it('still knows a file by its ending or its whole name', () => {
    expect(languageOf('src/app.ts').name).toBe('TypeScript');
    expect(languageOf('Dockerfile.dev').name).toBe('Dockerfile');
    expect(languageOf('docker/web.dockerfile').name).toBe('Dockerfile');
    expect(languageOf('.env.local').name).toBe('Env');
    expect(languageOf('LICENSE').name).toBe('Plain text');
  });
});
