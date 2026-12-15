import { sql } from "drizzle-orm";
import {
  check,
  customType,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

// Uint8Array keeps stored envelopes interoperable with WebCrypto without Node Buffer globals.
const binary = customType<{
  data: Uint8Array<ArrayBuffer>;
  driverData: ArrayBuffer | number[];
}>({
  dataType: () => "blob",
  toDriver: (value) => new Uint8Array(value).buffer,
  fromDriver: (value) => new Uint8Array(value),
});
// Composite keys make ownership part of every relationship, including vault rows.
export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey().notNull(),
  name: text("name").notNull(),
});

export const servers = sqliteTable(
  "servers",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    id: text("id").notNull(),
    slug: text("slug").notNull(),
    displayName: text("display_name").notNull(),
    transport: text("transport", { enum: ["http", "connector"] }).notNull(),
    url: text("url"),
    connectorId: text("connector_id"),
    authKind: text("auth_kind", {
      enum: ["none", "bearer", "header", "oauth"],
    }).notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    unique().on(t.workspaceId, t.slug),
    check("servers_transport", sql`${t.transport} in ('http','connector')`),
    check(
      "servers_auth_kind",
      sql`${t.authKind} in ('none','bearer','header','oauth')`,
    ),
    check("servers_https", sql`${t.url} is null or ${t.url} like 'https://%'`),
    check("servers_enabled", sql`${t.enabled} in (0,1)`),
    check(
      "servers_endpoint",
      sql`(${t.transport} = 'http' and ${t.url} is not null and ${t.connectorId} is null) or (${t.transport} = 'connector' and ${t.url} is null and ${t.connectorId} is not null)`,
    ),
  ],
);

export const secrets = sqliteTable(
  "secrets",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    field: text("field").notNull(),
    ciphertext: binary("ciphertext").notNull(),
    iv: binary("iv").notNull(),
    wrappedDek: binary("wrapped_dek").notNull(),
    wrapIv: binary("wrap_iv").notNull(),
    keyVersion: integer("key_version").notNull(),
    expiresAt: integer("expires_at"),
    updatedAt: integer("updated_at").notNull(),
    rotatedAt: integer("rotated_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId, t.field] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
    check("secrets_ciphertext_blob", sql`typeof(${t.ciphertext}) = 'blob'`),
    check("secrets_key_version", sql`${t.keyVersion} > 0`),
    check(
      "secrets_iv_length",
      sql`typeof(${t.iv}) = 'blob' and length(${t.iv}) = 12`,
    ),
    check(
      "secrets_wrap_iv_length",
      sql`typeof(${t.wrapIv}) = 'blob' and length(${t.wrapIv}) = 12`,
    ),
    check(
      "secrets_wrapped_dek_length",
      sql`typeof(${t.wrappedDek}) = 'blob' and length(${t.wrappedDek}) = 48`,
    ),
  ],
);

export const agents = sqliteTable(
  "agents",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    createdAt: integer("created_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    unique().on(t.workspaceId, t.keyHash),
    check("agents_prefix", sql`length(${t.keyPrefix}) = 12`),
    check(
      "agents_hash",
      sql`length(${t.keyHash}) = 64 and ${t.keyHash} not glob '*[^0-9a-f]*'`,
    ),
  ],
);

export const toolVersions = sqliteTable(
  "tool_versions",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    name: text("name").notNull(),
    fingerprint: text("fingerprint").notNull(),
    definition: text("definition").notNull(),
    observedAt: integer("observed_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId, t.name, t.fingerprint] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
  ],
);
export const toolCatalog = sqliteTable(
  "tool_catalog",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    name: text("name").notNull(),
    fingerprint: text("fingerprint").notNull(),
    definition: text("definition").notNull(),
    approvedFingerprint: text("approved_fingerprint"),
    approvedDefinition: text("approved_definition"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId, t.name] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
  ],
);
/** The owner's risk classification. Kept apart from the catalog so an upstream
 * can't shed it by dropping a tool and adding it back.
 */
export const toolRisks = sqliteTable(
  "tool_risks",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    name: text("name").notNull(),
    risk: text("risk", {
      enum: ["read", "write", "destructive", "money", "message"],
    }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId, t.name] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
    check(
      "tool_risk",
      sql`${t.risk} in ('read','write','destructive','money','message')`,
    ),
  ],
);
export const serverHealth = sqliteTable(
  "server_health",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    failures: integer("failures").notNull().default(0),
    status: text("status").notNull(),
    checkedAt: integer("checked_at").notNull(),
    openUntil: integer("open_until").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
    check("health_status", sql`${t.status} in ('up','degraded','down')`),
    check("health_failures", sql`${t.failures} >= 0`),
  ],
);

export const profiles = sqliteTable(
  "profiles",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    unique().on(t.workspaceId, t.name),
  ],
);
export const profileRules = sqliteTable(
  "profile_rules",
  {
    workspaceId: text("workspace_id").notNull(),
    profileId: text("profile_id").notNull(),
    id: text("id").notNull(),
    serverGlob: text("server_glob").notNull(),
    toolGlob: text("tool_glob").notNull(),
    effect: text("effect", { enum: ["allow", "deny", "approve"] }).notNull(),
    priority: integer("priority").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.profileId, t.id] }),
    foreignKey({
      columns: [t.workspaceId, t.profileId],
      foreignColumns: [profiles.workspaceId, profiles.id],
    }).onDelete("cascade"),
    check("rule_effect", sql`${t.effect} in ('allow','deny','approve')`),
    check(
      "rule_priority",
      sql`${t.priority} between 0 and 1000 and typeof(${t.priority}) = 'integer'`,
    ),
  ],
);
export const agentProfiles = sqliteTable(
  "agent_profiles",
  {
    workspaceId: text("workspace_id").notNull(),
    agentId: text("agent_id").notNull(),
    profileId: text("profile_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.agentId, t.profileId] }),
    // Profile deletion cascades and membership lookups go by profile.
    index("agent_profiles_profile").on(t.workspaceId, t.profileId),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.workspaceId, t.profileId],
      foreignColumns: [profiles.workspaceId, profiles.id],
    }).onDelete("cascade"),
  ],
);
/** Append-only key lifecycle trail: issued, rotated, revoked. Stores the display
 * prefix of the key involved, never the key or its hash.
 */
export const agentKeyEvents = sqliteTable(
  "agent_key_events",
  {
    workspaceId: text("workspace_id").notNull(),
    id: text("id").notNull(),
    agentId: text("agent_id").notNull(),
    event: text("event", { enum: ["issued", "rotated", "revoked"] }).notNull(),
    keyPrefix: text("key_prefix").notNull(),
    at: integer("at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    foreignKey({
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete("cascade"),
    check("key_event", sql`${t.event} in ('issued','rotated','revoked')`),
    index("agent_key_events_agent").on(t.workspaceId, t.agentId, t.at),
  ],
);
/** Browser sessions of the workspace owner, for the sign-in and consent pages. Holds
 * only digests: a copy of the database can't be used to sign in.
 */
export const ownerSessions = sqliteTable(
  "owner_sessions",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    idHash: text("id_hash").notNull(),
    /** Identifies the owner token used, so replacing it ends its sessions. */
    credentialId: text("credential_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.idHash] }),
    check(
      "owner_session_hash",
      sql`length(${t.idHash}) = 64 and ${t.idHash} not glob '*[^0-9a-f]*'`,
    ),
  ],
);
/** How the gateway is registered with a downstream server's authorization server.
 * Nothing here is secret: tokens and any client secret are sealed in `secrets`.
 */
export const oauthConnections = sqliteTable(
  "oauth_connections",
  {
    workspaceId: text("workspace_id").notNull(),
    serverId: text("server_id").notNull(),
    issuer: text("issuer").notNull(),
    tokenEndpoint: text("token_endpoint").notNull(),
    tokenAuthMethod: text("token_auth_method", {
      enum: ["none", "client_secret_basic", "client_secret_post"],
    }).notNull(),
    clientId: text("client_id").notNull(),
    registration: text("registration", {
      enum: ["static", "metadata", "dynamic"],
    }).notNull(),
    resource: text("resource"),
    scope: text("scope"),
    connectedAt: integer("connected_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.serverId] }),
    foreignKey({
      columns: [t.workspaceId, t.serverId],
      foreignColumns: [servers.workspaceId, servers.id],
    }).onDelete("cascade"),
    check(
      "oauth_connection_method",
      sql`${t.tokenAuthMethod} in ('none','client_secret_basic','client_secret_post')`,
    ),
    check(
      "oauth_connection_registration",
      sql`${t.registration} in ('static','metadata','dynamic')`,
    ),
    check(
      "oauth_connection_https",
      sql`${t.issuer} like 'https://%' and ${t.tokenEndpoint} like 'https://%'`,
    ),
  ],
);

/** Append-only journal; RegistryCoordinator is its sole writer per workspace. */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    sequence: integer("sequence").notNull(),
    id: text("id").notNull(),
    payload: text("payload").notNull(),
    previousHash: text("previous_hash").notNull(),
    hash: text("hash").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.sequence] }),
    unique().on(t.workspaceId, t.id),
    check("audit_positive_sequence", sql`${t.sequence} > 0`),
  ],
);

export const devices = sqliteTable(
  "devices",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.id] }),
    check("device_hash", sql`length(${t.tokenHash}) = 64`),
  ],
);

export const ownerPasskeys = sqliteTable(
  "owner_passkeys",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    id: text("id").notNull(),
    credentialId: text("credential_id").notNull(),
    publicKey: binary("public_key").notNull(),
    counter: integer("counter").notNull(),
    transports: text("transports").notNull(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.id] })],
);
export const ownerChallenges = sqliteTable(
  "owner_challenges",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id),
    idHash: text("id_hash").notNull(),
    credentialId: text("credential_id").notNull(),
    challenge: text("challenge").notNull(),
    purpose: text("purpose").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.idHash] }),
    check(
      "challenge_purpose",
      sql`${t.purpose} in ('registration','authentication')`,
    ),
  ],
);
