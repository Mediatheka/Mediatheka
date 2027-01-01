import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	index,
	integer,
	pgTable,
	text,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { safeInteger } from "./safe-integer.ts";

// Better Auth's models (user, account, session, verification) with snake_case columns and integer IDs
// (generateId: "serial"). app_user keeps Django's user_account columns so IDs, names and flags survive the database migration.
export const appUser = pgTable(
	"app_user",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		name: text("name").notNull(),
		// Better Auth requires a unique email; migrated accounts get a hidden placeholder (P2).
		email: text("email").notNull().unique("app_user_email_key"),
		emailVerified: boolean("email_verified").notNull().default(false),
		image: text("image"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
		// Django's case-sensitive unique account name; the username plugin signs in by it.
		username: varchar("username", { length: 150 }).notNull().unique("app_user_username_key"),
		displayUsername: text("display_username"),
		isStaff: boolean("is_staff").notNull(),
		isSuperuser: boolean("is_superuser").notNull(),
		lastLogin: timestamp("last_login", { withTimezone: true }),
	},
	(t) => [safeInteger("app_user", t.id), index("app_user_username_like_idx").on(t.username.op("varchar_pattern_ops"))],
);

export const authAccount = pgTable(
	"auth_account",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		// OIDC subject for federated rows, the user ID for credential rows.
		accountId: text("account_id").notNull(),
		// "credential" or the issuer-scoped "oidc-<sha256 prefix>".
		providerId: text("provider_id").notNull(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		accessToken: text("access_token"),
		refreshToken: text("refresh_token"),
		idToken: text("id_token"),
		accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
		refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
		scope: text("scope"),
		password: text("password"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		safeInteger("auth_account", t.id),
		// Django's federated_identity_key (issuer, subject): one account per identity.
		unique("auth_account_provider_account_key").on(t.providerId, t.accountId),
		// Django's one-to-one user_federatedidentity.account_id: at most one external identity per user.
		uniqueIndex("auth_account_one_identity").on(t.userId).where(sql`${t.providerId} <> 'credential'`),
		index("auth_account_user_id_idx").on(t.userId),
	],
);

export const authSession = pgTable(
	"auth_session",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		token: text("token").notNull().unique("auth_session_token_key"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		// Digest of the password hash a password session was created with; null for other sessions.
		credentialDigest: text("credential_digest"),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
	},
	(t) => [safeInteger("auth_session", t.id), index("auth_session_user_id_idx").on(t.userId)],
);

// Better Auth's signing secret: one generated row, independent of APP_PASSWORD, which only the app role reads.
// Django derived its SECRET_KEY from APP_PASSWORD, but nothing it gave to clients was signed with it;
// Better Auth signs every session cookie, which would hand clients an offline check for password guesses.
export const authSecret = pgTable(
	"auth_secret",
	{
		id: integer("id").primaryKey(),
		value: text("value").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("auth_secret_single_row", sql`${t.id} = 1`)],
);

export const authVerification = pgTable(
	"auth_verification",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [safeInteger("auth_verification", t.id), index("auth_verification_identifier_idx").on(t.identifier)],
);

// A browser extension's own key, "Authorization: Extension <key>": it works without a session, only on the routes
// shared/middleware/extension-key.ts lists, and is revoked on its own.
export const extensionKey = pgTable(
	"extension_key",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		name: varchar("name", { length: 80 }).notNull(),
		// SHA-256 of the key; the key itself is never stored.
		digest: text("digest").notNull().unique("extension_key_digest_key"),
		// auth_session.credential_digest of the session that created the key.
		credentialDigest: text("credential_digest"),
		created: timestamp("created", { withTimezone: true }).notNull(),
		lastUsed: timestamp("last_used", { withTimezone: true }),
	},
	(t) => [safeInteger("extension_key", t.id), index("extension_key_user_id_idx").on(t.userId)],
);

// DRF's authtoken_token: one token per user, "Authorization: Token <key>".
export const apiToken = pgTable(
	"api_token",
	{
		key: varchar("key", { length: 40 }).primaryKey(),
		created: timestamp("created", { withTimezone: true }).notNull(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.unique("api_token_user_id_key")
			.references(() => appUser.id, { onDelete: "cascade" }),
	},
	(t) => [index("api_token_key_like_idx").on(t.key.op("varchar_pattern_ops"))],
);

// Membership in the group named "admin" grants admin (check_admin).
export const userGroup = pgTable(
	"user_group",
	{
		id: integer("id").primaryKey().generatedByDefaultAsIdentity(),
		name: varchar("name", { length: 150 }).notNull().unique("user_group_name_key"),
	},
	(t) => [index("user_group_name_like_idx").on(t.name.op("varchar_pattern_ops"))],
);

export const userGroupMember = pgTable(
	"user_group_member",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		groupId: integer("group_id")
			.notNull()
			.references(() => userGroup.id, { onDelete: "cascade" }),
	},
	(t) => [
		safeInteger("user_group_member", t.id),
		unique("user_group_member_user_group_key").on(t.userId, t.groupId),
		index("user_group_member_user_id_idx").on(t.userId),
		index("user_group_member_group_id_idx").on(t.groupId),
	],
);
