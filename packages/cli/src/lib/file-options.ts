import { readFile, stat } from "node:fs/promises";
import { markFileOptionsLoaded } from "./telemetry/lifecycle.js";
import { sanitizeTerminalText } from "./ui/sanitize.js";
import type { FlagDescriptor } from "./schema-flags.js";
import type { Argv, Options } from "yargs";

const SUFFIX = ":file";

type FileOption = Pick<Options, "type" | "array" | "alias">;
type OptionRegistrar = { option(name: string, definition: Options): unknown };
type RegisteredFileOption = {
	flags: [string, ...string[]];
	definition: FileOption;
};

export function fileOptionToken(token: string): string | undefined {
	return /^--([\w:-]+):file(?:=|$)/.exec(token)?.[1];
}

const fileOptions = new WeakMap<
	object,
	{ requested: Set<string>; registered: Map<string, RegisteredFileOption> }
>();

const kebabCase = (name: string) =>
	name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);

const companion = {
	type: "string",
	array: true,
	nargs: 1,
	hidden: true,
} as const;

async function readValue(option: string, value: unknown): Promise<string> {
	if (typeof value !== "string" || !value) {
		throw new Error(`--${option} requires a file path.`);
	}
	try {
		if ((await stat(value)).isFile()) {
			return await readFile(value, "utf8");
		}
	} catch (error) {
		const reason =
			error instanceof Error &&
			"code" in error &&
			typeof error.code === "string"
				? ` (${sanitizeTerminalText(error.code)})`
				: "";
		throw new Error(
			`--${option}: cannot read file '${sanitizeTerminalText(value)}'${reason}.`,
			{ cause: error }
		);
	}
	throw new Error(
		`--${option}: '${sanitizeTerminalText(value)}' is not a regular file.`
	);
}

export function configureFileOptions(
	yargs: Argv,
	args: readonly string[]
): void {
	const requested = new Set(
		args.map(fileOptionToken).filter((name) => name !== undefined)
	);
	if (requested.size === 0) {
		return;
	}
	const registered = new Map<string, RegisteredFileOption>();
	fileOptions.set(yargs, { requested, registered });
	yargs.middleware(async (argv) => {
		const parsed = yargs.parsed as
			| (Argv["parsed"] & { defaulted?: Record<string, true> })
			| false;
		if (argv.help || !parsed || parsed.error) {
			return;
		}
		const { aliases, defaulted } = parsed;
		for (const [
			name,
			{
				flags: [flag],
				definition,
			},
		] of registered) {
			const paths: unknown = argv[flag];
			if (paths === undefined) {
				continue;
			}
			const names = [name, ...(aliases[name] ?? [])];
			if (
				!names.some((alias) => defaulted && Object.hasOwn(defaulted, alias)) &&
				names.some((alias) => Object.hasOwn(argv, alias))
			) {
				throw new Error(`Use either --${name} or --${flag}, not both.`);
			}
			const isArray = definition.array || definition.type === "array";
			if (!Array.isArray(paths) || (!isArray && paths.length !== 1)) {
				throw new Error(
					`--${flag} expects ${isArray ? "a file path" : "one file path"}.`
				);
			}
			const values = await Promise.all(
				paths.map((path: unknown) => readValue(flag, path))
			);
			let value: unknown = isArray ? values : values[0];
			if (definition.type === "boolean") {
				const text = values[0]?.trim();
				if (text !== "true" && text !== "false") {
					throw new Error(`--${flag} expects file contents of true or false.`);
				}
				value = text === "true";
			} else if (definition.type === "number") {
				const numbers = values.map((text) =>
					text.trim() === "" ? Number.NaN : Number(text)
				);
				if (!numbers.every(Number.isFinite)) {
					throw new Error(`--${flag} expects a finite number.`);
				}
				value = isArray ? numbers : numbers[0];
			}
			for (const alias of names) {
				argv[alias] = value;
			}
			markFileOptionsLoaded(names);
			for (const alias of [flag, ...(aliases[flag] ?? [])]) {
				delete argv[alias];
			}
		}
	}, true);
}

export function registerFileOptions(
	yargs: OptionRegistrar,
	options: Record<string, FileOption>
): void {
	const state = fileOptions.get(yargs);
	if (!state) {
		return;
	}
	for (const [name, definition] of Object.entries(options)) {
		const names = new Set([
			name,
			...(typeof definition.alias === "string"
				? [definition.alias]
				: (definition.alias ?? [])),
		]);
		const flags = [...state.requested]
			.filter(
				(requested) => names.has(requested) || names.has(kebabCase(requested))
			)
			.map((requested) => `${requested}${SUFFIX}`);
		const [flag, ...alias] = flags;
		if (flag) {
			yargs.option(flag, { ...companion, ...(alias.length ? { alias } : {}) });
			state.registered.set(name, { flags: [flag, ...alias], definition });
		}
	}
}

export function withFileOptions<T, O extends Record<string, Options>>(
	yargs: Argv<T>,
	options: O
) {
	registerFileOptions(yargs, options);
	return yargs.option(options);
}

export function registerSchemaFileOptions(yargs: OptionRegistrar): void {
	const state = fileOptions.get(yargs);
	if (!state) {
		return;
	}
	const staticFlags = new Set(
		[...state.registered.values()].flatMap(({ flags }) => flags)
	);
	for (const name of state.requested) {
		const flag = `${name}${SUFFIX}`;
		if (!staticFlags.has(flag)) {
			yargs.option(flag, companion);
		}
	}
}

export async function resolveSchemaFileOptions(
	argv: Record<string, unknown>,
	fields: readonly Pick<FlagDescriptor, "name" | "type" | "schema">[],
	camelCase: (name: string) => string
): Promise<void> {
	for (const { name, type, schema } of fields) {
		const option = `${name}${SUFFIX}`;
		const alias = camelCase(name);
		const aliasOption = `${alias}${SUFFIX}`;
		const paths = argv[option] ?? argv[aliasOption];
		if (paths === undefined) {
			continue;
		}
		if (!Array.isArray(paths) || paths.length !== 1) {
			throw new Error(`--${option} expects one file path.`);
		}
		if (Object.hasOwn(argv, name) || Object.hasOwn(argv, alias)) {
			throw new Error(`Use either --${name} or --${option}, not both.`);
		}
		const text = await readValue(option, paths[0]);
		const schemaType = schema.type;
		const nullOnly =
			schemaType === "null" ||
			(Array.isArray(schemaType) &&
				schemaType.length === 1 &&
				schemaType[0] === "null");
		argv[name] = type === "boolean" || nullOnly ? text.trim() : text;
		markFileOptionsLoaded([name, alias]);
		delete argv[option];
		delete argv[aliasOption];
	}
}
