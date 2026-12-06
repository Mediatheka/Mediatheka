import { asc, eq, sql } from "drizzle-orm";
import type { Database, Executor } from "../../shared/db/client.ts";
import { appUser, userGroup, userGroupMember, userSettings } from "../../shared/db/schema/index.ts";
import {
	mergeUserConfig,
	normalizeStored,
	representUserConfig,
	type Stored,
	type UserConfig,
	type UserConfigUpdate,
} from "./schema.ts";

export type Account = {
	id: number;
	name: string;
	is_superuser: boolean;
	is_staff: boolean;
	groups: number[];
	user_permissions: never[];
	/** UTC with microseconds, "YYYY-MM-DD HH:MM:SS.ffffff"; the router formats it like DRF. */
	lastLogin: string | null;
	can_manage_app: boolean;
	can_administer: boolean;
};

/** AccountSerializer's data for one account; throws when it does not exist (Account.objects.get). */
export async function readAccount({ db }: Executor, userId: number): Promise<Account> {
	const [user] = await db
		.select({
			id: appUser.id,
			name: appUser.username,
			isStaff: appUser.isStaff,
			isSuperuser: appUser.isSuperuser,
			lastLogin: sql<string | null>`to_char(${appUser.lastLogin} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')`,
		})
		.from(appUser)
		.where(eq(appUser.id, userId));
	if (!user) throw new Error(`account ${userId} does not exist`);
	const groups = await db
		.select({ id: userGroup.id, name: userGroup.name })
		.from(userGroupMember)
		.innerJoin(userGroup, eq(userGroup.id, userGroupMember.groupId))
		.where(eq(userGroupMember.userId, userId))
		.orderBy(asc(userGroupMember.id));
	// check_admin (common/views_base.py): is_staff or membership in the group named "admin".
	const admin = user.isStaff || groups.some((group) => group.name === "admin");
	return {
		id: user.id,
		name: user.name,
		is_superuser: user.isSuperuser,
		is_staff: user.isStaff,
		groups: groups.map((group) => group.id),
		// Model permissions are dropped with the admin site (ruling P1).
		user_permissions: [],
		lastLogin: user.lastLogin,
		can_manage_app: admin,
		can_administer: admin,
	};
}

/** The account's settings row under a row lock, created empty when missing (UserSettings.objects.get_or_create). */
async function lockStored({ db }: Executor, userId: number): Promise<unknown> {
	const select = async () =>
		(
			await db
				.select({ values: userSettings.values })
				.from(userSettings)
				.where(eq(userSettings.userId, userId))
				.for("update")
		)[0];
	const row =
		(await select()) ??
		(await db
			.insert(userSettings)
			.values({ userId, values: sql`'{}'::jsonb` })
			.onConflictDoNothing()
			.returning({ values: userSettings.values })
			.then(([inserted]) => inserted)) ??
		// Another request created it in between.
		(await select());
	if (!row) throw new Error(`user_settings row of account ${userId} is missing after creating it`);
	return row.values;
}

async function store({ db }: Executor, userId: number, values: Stored): Promise<void> {
	// Cast from text: postgres-js would otherwise encode the JSON a second time.
	await db
		.update(userSettings)
		.set({ values: sql`${JSON.stringify(values)}::jsonb` })
		.where(eq(userSettings.userId, userId));
}

async function normalized(tx: Executor, userId: number, values: unknown): Promise<UserConfig> {
	const next = normalizeStored(values);
	if (next !== null) await store(tx, userId, next);
	return representUserConfig(next ?? (values as Stored));
}

/** UserConfig(user_id).get_config(): stores the defaults it fills in, as Django does on read. */
export function readUserConfig(database: Database, userId: number): Promise<UserConfig> {
	return database.transaction(async (tx) => normalized(tx, userId, await lockStored(tx, userId)));
}

/** UserConfig.update_config under the row lock, so concurrent updates of other keys survive, then get_config. */
export function updateUserConfig(database: Database, userId: number, update: UserConfigUpdate): Promise<UserConfig> {
	return database.transaction(async (tx) => {
		const merged = mergeUserConfig(await lockStored(tx, userId), update);
		await store(tx, userId, merged);
		return normalized(tx, userId, merged);
	});
}

export type UsersService = {
	account(userId: number): Promise<Account>;
	readConfig(userId: number): Promise<UserConfig>;
	updateConfig(userId: number, update: UserConfigUpdate): Promise<UserConfig>;
};

export function createUsersService(database: Database): UsersService {
	return {
		account: (userId) => readAccount(database, userId),
		readConfig: (userId) => readUserConfig(database, userId),
		updateConfig: (userId, update) => updateUserConfig(database, userId, update),
	};
}
