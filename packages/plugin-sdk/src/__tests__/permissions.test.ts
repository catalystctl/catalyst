import { describe, expect, it } from 'vitest';
import { definePermissions, defineUserPermissions, MAX_USER_PERMISSIONS } from '../permissions.js';

describe('defineUserPermissions', () => {
  it('accepts valid entries and dedupes nothing silently', () => {
    expect(
      defineUserPermissions(
        { id: 'tickets.view', label: 'View the ticket queue' },
        { id: 'tickets.reply', label: 'Reply to tickets', description: 'Also sends the reply email.' },
        { id: 'tickets.manage', label: 'Manage tickets', scope: 'server' },
      ),
    ).toEqual({
      userPermissions: [
        { id: 'tickets.view', label: 'View the ticket queue' },
        { id: 'tickets.reply', label: 'Reply to tickets', description: 'Also sends the reply email.' },
        { id: 'tickets.manage', label: 'Manage tickets', scope: 'server' },
      ],
    });
  });

  it('rejects ids the panel manifest validator refuses', () => {
    expect(() => defineUserPermissions({ id: 'Tickets View', label: 'Bad id' })).toThrow(/invalid permission id/);
    expect(() => defineUserPermissions({ id: '*', label: 'Wildcard' })).toThrow(/invalid permission id/);
    expect(() => defineUserPermissions({ id: 'a'.repeat(65), label: 'Too long' })).toThrow(/invalid permission id/);
    expect(() => defineUserPermissions({ id: '', label: 'Empty' })).toThrow(/needs an "id"/);
  });

  it('bounds labels and descriptions and caps the entry count', () => {
    expect(() => defineUserPermissions({ id: 'a.view', label: 'A'.repeat(65) })).toThrow(/1-64 characters/);
    expect(() => defineUserPermissions({ id: 'a.view', label: '' })).toThrow(/1-64 characters/);
    expect(() =>
      defineUserPermissions({ id: 'a.view', label: 'View', description: 'x'.repeat(201) }),
    ).toThrow(/1-200 characters/);
    const many = Array.from({ length: MAX_USER_PERMISSIONS + 1 }, (_, i) => ({
      id: `p${i}.view`,
      label: `Perm ${i}`,
    }));
    expect(() => defineUserPermissions(...many)).toThrow(/at most 32/);
  });

  it('rejects duplicate ids because the panel rejects them at discovery', () => {
    expect(() =>
      defineUserPermissions(
        { id: 'tickets.view', label: 'One' },
        { id: 'tickets.view', label: 'Two' },
      ),
    ).toThrow(/duplicate permission id/);
  });

  it('rejects grant families the panel manifest validator refuses', () => {
    expect(() =>
      defineUserPermissions({ id: 'tickets.view', label: 'View', scope: 'node' as 'panel' }),
    ).toThrow(/scope must be "panel" or "server"/);
  });
});

describe('definePermissions', () => {
  it('keeps existing token dedupe and description truncation behaviour', () => {
    expect(
      definePermissions('server.read', { token: 'server.read' }, { token: 'tickets.read', description: 'Read' }),
    ).toEqual({ permissions: ['server.read', 'tickets.read'], permissionDescriptions: { 'tickets.read': 'Read' } });
  });
});
