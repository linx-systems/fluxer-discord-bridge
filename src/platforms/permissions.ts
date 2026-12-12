export const PERM = {
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  VIEW_CHANNEL: 1n << 10n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
  CONNECT: 1n << 20n,
  SPEAK: 1n << 21n,
  MANAGE_WEBHOOKS: 1n << 29n,
} as const;

const MANAGE_MASK = PERM.ADMINISTRATOR | PERM.MANAGE_CHANNELS | PERM.MANAGE_WEBHOOKS;

export function canManageBridge(permissions: bigint): boolean {
  return (permissions & MANAGE_MASK) !== 0n;
}

export function canManageBridgeInChannel(permissions: bigint): boolean {
  return (
    (permissions & PERM.ADMINISTRATOR) !== 0n ||
    ((permissions & PERM.VIEW_CHANNEL) !== 0n && canManageBridge(permissions))
  );
}

export function parsePermissions(v: string | number | undefined | null): bigint {
  try {
    const n = v == null ? 0n : BigInt(v);
    return n >= 0n ? n : 0n;
  } catch {
    return 0n;
  }
}

export interface GuildInfo {
  guildId: string;
  ownerId: string;
  /** Role permissions by role id; the @everyone role has the guild id. */
  rolePermissions: Record<string, string>;
  memberRoleIds: string[];
  userId: string;
}

/** Guild-level permissions of a member (no channel overwrites). The owner and Administrator may do anything. */
export function guildPermissions(g: GuildInfo): bigint {
  if (g.ownerId === g.userId) return ~0n;
  let perms = parsePermissions(g.rolePermissions[g.guildId]);
  for (const r of g.memberRoleIds) perms |= parsePermissions(g.rolePermissions[r]);
  if (perms & PERM.ADMINISTRATOR) return ~0n;
  return perms;
}

export interface Overwrite {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

export function channelPermissions(g: GuildInfo, overwrites: Overwrite[]): bigint {
  let bits = guildPermissions(g);
  if (bits & PERM.ADMINISTRATOR) return bits;
  for (const entries of [
    overwrites.filter((o) => o.type === 0 && o.id === g.guildId),
    overwrites.filter((o) => o.type === 0 && o.id !== g.guildId && g.memberRoleIds.includes(o.id)),
    overwrites.filter((o) => o.type === 1 && o.id === g.userId),
  ]) {
    let allow = 0n;
    let deny = 0n;
    for (const o of entries) {
      allow |= parsePermissions(o.allow);
      deny |= parsePermissions(o.deny);
    }
    bits = (bits & ~deny) | (allow & ~PERM.ADMINISTRATOR);
  }
  return bits;
}

/** Fetch fresh guild, member and channel data for a permission check outside an interaction. */
export async function canManageChannel(
  get: (route: `/${string}`) => Promise<unknown>,
  guildId: string | undefined,
  userId: string,
  channelId: string,
): Promise<boolean> {
  try {
    return canManageBridgeInChannel(await fetchChannelPermissions(get, guildId, userId, channelId));
  } catch {
    return false;
  }
}

export async function fetchChannelPermissions(
  get: (route: `/${string}`) => Promise<unknown>,
  guildId: string | undefined,
  userId: string,
  channelId: string,
): Promise<bigint> {
  if (!guildId) return 0n;
  const [guild, member, roles, location] = (await Promise.all([
    get(`/guilds/${guildId}`),
    get(`/guilds/${guildId}/members/${userId}`),
    get(`/guilds/${guildId}/roles`),
    get(`/channels/${channelId}`),
  ])) as [
    { owner_id: string },
    { roles?: string[] },
    Array<{ id: string; permissions: string }>,
    { guild_id?: string; permission_overwrites?: Overwrite[]; type?: number; parent_id?: string },
  ];
  if (location.guild_id !== guildId) return 0n;
  // Thread permissions are inherited from the parent.
  const thread = location.type === 10 || location.type === 11 || location.type === 12;
  const channel =
    thread && /^\d{1,20}$/.test(location.parent_id ?? '')
      ? ((await get(`/channels/${location.parent_id}`)) as typeof location)
      : location;
  if ((thread && channel === location) || channel.guild_id !== guildId || !Array.isArray(channel.permission_overwrites))
    return 0n;
  return channelPermissions(
    {
      guildId,
      ownerId: guild.owner_id,
      userId,
      memberRoleIds: member.roles ?? [],
      rolePermissions: Object.fromEntries(roles.map((r) => [r.id, r.permissions])),
    },
    channel.permission_overwrites,
  );
}
