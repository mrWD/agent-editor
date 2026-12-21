import { describe, expect, it } from 'vitest';
import { placeOfIssue, type Place } from './issuePlace';

const places: Place[] = [
  { projectId: 'b', name: 'backend', linearTeam: 'APP' },
  { projectId: 'f', name: 'frontend', linearTeam: 'APP' },
  { projectId: 'o', name: 'ops-tools', linearTeam: 'OPS' },
];

describe('placeOfIssue', () => {
  it('starts an issue in the folder its label names, whatever the case and dashes', () => {
    expect(placeOfIssue('APP-1', ['Frontend'], places)).toBe('f');
    expect(placeOfIssue('APP-2', ['Maintenance', 'front-end'], places)).toBe('f');
    expect(placeOfIssue('APP-3', ['Backend'], places)).toBe('b');
  });

  it('reads a label of the same side: "API" is the backend, "UI" the frontend', () => {
    expect(placeOfIssue('APP-4', ['API'], places)).toBe('b');
    expect(placeOfIssue('APP-5', ['ui'], places)).toBe('f');
  });

  it('knows a folder by a word of its name', () => {
    const named = [
      { projectId: 'b', name: 'appose-backend', linearTeam: 'APP' },
      { projectId: 'f', name: 'appose_web', linearTeam: 'APP' },
    ];
    expect(placeOfIssue('APP-6', ['Frontend'], named)).toBe('f');
    expect(placeOfIssue('APP-7', ['backend'], named)).toBe('b');
  });

  it('with no label that fits, takes the project of its team, else the first', () => {
    expect(placeOfIssue('APP-8', ['Maintenance'], places)).toBe('b');
    expect(placeOfIssue('OPS-1', [], places)).toBe('o');
    expect(placeOfIssue('XYZ-1', ['Bug'], places)).toBe('b');
    expect(placeOfIssue('APP-9', [], [])).toBe('');
  });

  it('prefers the projects of the issue’s team, and looks among all when none of them fits', () => {
    const shared = [...places, { projectId: 'f2', name: 'frontend', linearTeam: 'WEB' }];
    expect(placeOfIssue('APP-10', ['Frontend'], shared)).toBe('f');
    expect(placeOfIssue('OPS-2', ['Frontend'], shared)).toBe('f');
  });
});
