import { describe, expect, it } from 'vitest';
import { installerName, missingTool } from './tools';

describe('missingTool', () => {
  it('names the tool the core says is missing, and nothing for any other complaint', () => {
    expect(missingTool('The `glab` command was not found. Install it to work with GitLab from here.')).toBe('glab');
    expect(missingTool('The `gh` command was not found. Install it to work with GitHub from here.')).toBe('gh');
    expect(missingTool('`glab` is at /opt/homebrew/bin/glab but could not be started: Permission denied')).toBeNull();
    expect(missingTool('glab: 401 Unauthorized')).toBeNull();
    expect(missingTool(null)).toBeNull();
  });
});

describe('installerName', () => {
  it('is winget on Windows and Homebrew elsewhere', () => {
    expect(installerName('Win32')).toBe('winget');
    expect(installerName('MacIntel')).toBe('Homebrew');
    expect(installerName('Linux x86_64')).toBe('Homebrew');
  });
});
