import { describe, expect, it } from 'vitest';
import { canManageBridge, guildPermissions, PERM, parsePermissions } from '../../src/platforms/permissions.js';

const base = {
  guildId: 'G',
  ownerId: 'owner',
  userId: 'u',
  memberRoleIds: [] as string[],
  rolePermissions: { G: '0' } as Record<string, string>,
};

describe('permissions', () => {
  it('plain member may not', () => {
    expect(canManageBridge(guildPermissions({ ...base, rolePermissions: { G: String(1n << 11n) } }))).toBe(false);
  });
  it('Manage Channels, Manage Webhooks and Administrator through roles', () => {
    for (const p of [PERM.MANAGE_CHANNELS, PERM.MANAGE_WEBHOOKS, PERM.ADMINISTRATOR]) {
      expect(
        canManageBridge(guildPermissions({ ...base, memberRoleIds: ['r'], rolePermissions: { G: '0', r: String(p) } })),
      ).toBe(true);
    }
  });
  it('@everyone permissions count', () => {
    expect(canManageBridge(guildPermissions({ ...base, rolePermissions: { G: String(PERM.MANAGE_CHANNELS) } }))).toBe(
      true,
    );
  });
  it('parses garbage as no permissions', () => {
    expect(parsePermissions('nope')).toBe(0n);
    expect(parsePermissions(undefined)).toBe(0n);
    expect(parsePermissions('8')).toBe(8n);
  });
});

describe('permissions edge cases', () => {
  it('ORs the permissions of several roles', () => {
    const g = {
      ...base,
      memberRoleIds: ['a', 'b'],
      rolePermissions: { G: '0', a: String(1n << 11n), b: String(PERM.MANAGE_WEBHOOKS) },
    };
    expect(canManageBridge(guildPermissions(g))).toBe(true);
  });
  it('ignores roles the member has but the guild does not list, and a missing @everyone entry', () => {
    expect(canManageBridge(guildPermissions({ ...base, memberRoleIds: ['ghost'], rolePermissions: {} }))).toBe(false);
  });
  it('does not count permissions of roles the member does not have', () => {
    expect(
      canManageBridge(guildPermissions({ ...base, rolePermissions: { G: '0', admin: String(PERM.ADMINISTRATOR) } })),
    ).toBe(false);
  });
  it('the owner is allowed even without any role data', () => {
    expect(canManageBridge(guildPermissions({ ...base, userId: 'owner', rolePermissions: {} }))).toBe(true);
  });
  it('Administrator in a role grants everything, also bits that are not set', () => {
    expect(
      guildPermissions({ ...base, memberRoleIds: ['r'], rolePermissions: { G: '0', r: String(PERM.ADMINISTRATOR) } }),
    ).toBe(~0n);
  });
  it('handles permission strings beyond 53 bits without precision loss', () => {
    const big = (1n << 60n) | PERM.MANAGE_CHANNELS;
    expect(canManageBridge(guildPermissions({ ...base, rolePermissions: { G: big.toString() } }))).toBe(true);
    expect(canManageBridge(guildPermissions({ ...base, rolePermissions: { G: (1n << 60n).toString() } }))).toBe(false);
  });
  it('parses numbers, hex, blank and malformed input', () => {
    expect(parsePermissions(8)).toBe(8n);
    expect(parsePermissions('0x8')).toBe(8n);
    expect(parsePermissions('')).toBe(0n);
    expect(parsePermissions(null)).toBe(0n);
    expect(parsePermissions('1.5')).toBe(0n);
    expect(parsePermissions('8 and more')).toBe(0n);
    expect(parsePermissions(1.5)).toBe(0n);
  });
  it('canManageBridge needs one of the three bits', () => {
    expect(canManageBridge(0n)).toBe(false);
    expect(canManageBridge(1n << 11n)).toBe(false);
    expect(canManageBridge(PERM.MANAGE_CHANNELS)).toBe(true);
  });
});

describe('regressions', () => {
  it('BUG-13 negative permission strings are not treated as all permissions', () => {
    expect(parsePermissions('-8')).toBe(0n);
  });
});
