export interface SchemaIssue {
	code: string;
	path: (string | number)[];
	message: string;
	expected?: string;
	received?: string;
	values?: unknown[];
	origin?: string;
	minimum?: number;
	maximum?: number;
	inclusive?: boolean;
	exact?: boolean;
	format?: string;
	pattern?: string;
	note?: string;
	keys?: string[];
	discriminator?: string;
	options?: unknown[];
	errors?: SchemaIssue[][];
}

export class SchemaError extends Error {
	readonly issues: SchemaIssue[];
	constructor(issues: SchemaIssue[]) {
		super(JSON.stringify(issues, null, 2));
		this.name = "SchemaError";
		this.issues = issues;
	}
}

export type SafeParseResult<T> =
	| { success: true; data: T; error?: never }
	| { success: false; data?: never; error: SchemaError };

type Check =
	| readonly [0] // trim
	| readonly [1, number] // minLength
	| readonly [2, number] // maxLength
	| readonly [3] // url
	| readonly [4] // isoDate
	| readonly [5] // int
	| readonly [6] // positive
	| readonly [7] // nonnegative
	| readonly [8, number] // maximum
	| readonly [9, number]; // exact length

const K_STR = 0;
const K_NUM = 1;
const K_BOOL = 2;
const K_LIT = 3;
const K_ENUM = 4;
const K_ANY = 5;
const K_OPT = 6;
const K_NULL = 7;
const K_DEF = 8;
const K_ARR = 9;
const K_OBJ = 10;
const K_DUNION = 11;
const K_UNION = 12;

type Shape = Record<string, Schema<any>>;

interface BaseDef {
	k: number;
	c?: readonly Check[];
	v?: any;
	i?: Schema<any>;
	d?: any;
	s?: Shape;
	st?: boolean;
	ca?: Schema<any>;
	disc?: string;
	options?: readonly Schema<any>[];
}

const ERR = "Invalid input";
const SAFE_INT_NOTE = "Integers must be within the safe integer range.";
const ISO_DATE_PATTERN =
	"/^(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))$/";
const hasOwn = Object.prototype.hasOwnProperty;

function push(
	issues: SchemaIssue[],
	code: string,
	path: (string | number)[],
	extra?: Omit<SchemaIssue, "code" | "path" | "message">,
): void {
	issues.push(extra ? { ...extra, code, path, message: ERR } : { code, path, message: ERR });
}

function discriminatorValues(options: readonly Schema<any>[], disc: string): unknown[] {
	const out: unknown[] = [];
	for (let i = 0; i < options.length; i++) {
		const fieldDef = options[i].def.s?.[disc]?.def;
		if (fieldDef?.k === K_LIT) out.push(fieldDef.v);
		else if (fieldDef?.k === K_ENUM) out.push(...(fieldDef.v as readonly unknown[]));
	}
	return out;
}

function isIsoDate(s: string): boolean {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
	if (!m) return false;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	if (mo < 1 || mo > 12 || d < 1) return false;
	const max = mo === 2
		? ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28)
		: (mo === 4 || mo === 6 || mo === 9 || mo === 11 ? 30 : 31);
	return d <= max;
}

function run(def: BaseDef, val: unknown, path: (string | number)[], issues: SchemaIssue[]): unknown {
	switch (def.k) {
		case K_ANY:
			return val;
		case K_BOOL:
			if (typeof val === "boolean") return val;
			push(issues, "invalid_type", path, { expected: "boolean" });
			return val;
		case K_LIT:
			if (val === def.v) return val;
			push(issues, "invalid_value", path, { values: [def.v] });
			return val;
		case K_ENUM:
			if ((def.v as readonly unknown[]).includes(val)) return val;
			push(issues, "invalid_value", path, { values: [...(def.v as readonly unknown[])] });
			return val;
		case K_STR: {
			if (typeof val !== "string") {
				push(issues, "invalid_type", path, { expected: "string" });
				if (Array.isArray(val) && def.c) {
					for (let i = 0; i < def.c.length; i++) {
						const ch = def.c[i];
						if (ch[0] === 1 && val.length < (ch[1] as number)) {
							push(issues, "too_small", path, { origin: "array", minimum: ch[1] as number, inclusive: true });
						} else if (ch[0] === 2 && val.length > (ch[1] as number)) {
							push(issues, "too_big", path, { origin: "array", maximum: ch[1] as number, inclusive: true });
						}
					}
				}
				return val;
			}
			let s = val;
			const checks = def.c;
			if (checks) {
				for (let i = 0; i < checks.length; i++) {
					const ch = checks[i];
					const op = ch[0];
					if (op === 0) s = s.trim();
					else if (op === 1) {
						if (s.length < (ch[1] as number)) {
							push(issues, "too_small", path, { origin: "string", minimum: ch[1] as number, inclusive: true });
						}
					} else if (op === 2) {
						if (s.length > (ch[1] as number)) {
							push(issues, "too_big", path, { origin: "string", maximum: ch[1] as number, inclusive: true });
						}
					} else if (op === 3) {
						const t = s.trim();
						try {
							new URL(t);
							s = t;
						} catch {
							push(issues, "invalid_format", path, { format: "url" });
						}
					} else if (op === 4 && !isIsoDate(s)) {
						push(issues, "invalid_format", path, { origin: "string", format: "date", pattern: ISO_DATE_PATTERN });
					}
				}
			}
			return s;
		}
		case K_NUM: {
			if (typeof val !== "number" || !Number.isFinite(val)) {
				push(
					issues,
					"invalid_type",
					path,
					typeof val === "number"
						? { expected: "number", received: Number.isNaN(val) ? "NaN" : "Infinity" }
						: { expected: "number" },
				);
				return val;
			}
			const checks = def.c;
			if (checks) {
				for (let i = 0; i < checks.length; i++) {
					const ch = checks[i];
					const op = ch[0];
					if (op === 5) {
						if (!Number.isInteger(val)) {
							push(issues, "invalid_type", path, { expected: "int", format: "safeint" });
							break;
						}
						if (val > Number.MAX_SAFE_INTEGER) {
							push(issues, "too_big", path, {
								maximum: Number.MAX_SAFE_INTEGER,
								note: SAFE_INT_NOTE,
								origin: "int",
								inclusive: true,
							});
						} else if (val < Number.MIN_SAFE_INTEGER) {
							push(issues, "too_small", path, {
								minimum: Number.MIN_SAFE_INTEGER,
								note: SAFE_INT_NOTE,
								origin: "int",
								inclusive: true,
							});
						}
					} else if (op === 6) {
						if (val <= 0) push(issues, "too_small", path, { origin: "number", minimum: 0, inclusive: false });
					} else if (op === 7) {
						if (val < 0) push(issues, "too_small", path, { origin: "number", minimum: 0, inclusive: true });
					} else if (op === 8 && val > (ch[1] as number)) {
						push(issues, "too_big", path, { origin: "number", maximum: ch[1] as number, inclusive: true });
					}
				}
			}
			return val;
		}
		case K_OPT:
			return val === undefined ? undefined : run(def.i!.def, val, path, issues);
		case K_NULL:
			return val === null ? null : run(def.i!.def, val, path, issues);
		case K_DEF:
			if (val === undefined) return Array.isArray(def.d) ? def.d.slice() : def.d;
			return run(def.i!.def, val, path, issues);
		case K_ARR: {
			if (!Array.isArray(val)) {
				push(issues, "invalid_type", path, { expected: "array" });
				return val;
			}
			const len = val.length;
			const out = new Array(len);
			const elemDef = def.i!.def;
			for (let i = 0; i < len; i++) {
				out[i] = run(elemDef, val[i], [...path, i], issues);
			}
			const checks = def.c;
			if (checks) {
				for (let i = 0; i < checks.length; i++) {
					const ch = checks[i];
					if (ch[0] === 1 && len < (ch[1] as number)) {
						push(issues, "too_small", path, { origin: "array", minimum: ch[1] as number, inclusive: true });
					} else if (ch[0] === 9) {
						const n = ch[1] as number;
						if (len < n) push(issues, "too_small", path, { origin: "array", minimum: n, inclusive: true, exact: true });
						else if (len > n) push(issues, "too_big", path, { origin: "array", maximum: n, inclusive: true, exact: true });
					}
				}
			}
			return out;
		}
		case K_OBJ: {
			if (val === null || typeof val !== "object" || Array.isArray(val)) {
				push(issues, "invalid_type", path, { expected: "object" });
				return val;
			}
			const rec = val as Record<string, unknown>;
			const shape = def.s!;
			const out: Record<string, unknown> = {};
			for (const k in shape) {
				const present = hasOwn.call(rec, k);
				const fieldDef = shape[k].def;
				if (!present && fieldDef.k === K_ANY) {
					push(issues, "invalid_type", [...path, k], { expected: "nonoptional" });
					continue;
				}
				const parsed = run(fieldDef, present ? rec[k] : undefined, [...path, k], issues);
				if (parsed !== undefined || present) out[k] = parsed;
			}
			if (def.st || def.ca) {
				let extra: string[] | undefined;
				for (const k in rec) {
					if (!hasOwn.call(rec, k) || hasOwn.call(shape, k)) continue;
					if (def.st) {
						(extra ??= []).push(k);
					} else {
						out[k] = run(def.ca!.def, rec[k], [...path, k], issues);
					}
				}
				if (extra) push(issues, "unrecognized_keys", path, { keys: extra });
			}
			return out;
		}
		case K_DUNION: {
			if (val === null || typeof val !== "object" || Array.isArray(val)) {
				push(issues, "invalid_type", path, { expected: "object" });
				return val;
			}
			const disc = def.disc!;
			const tag = (val as Record<string, unknown>)[disc];
			const opts = def.options!;
			for (let i = 0; i < opts.length; i++) {
				const optDef = opts[i].def;
				const fieldDef = optDef.s?.[disc]?.def;
				if (
					(fieldDef?.k === K_LIT && fieldDef.v === tag) ||
					(fieldDef?.k === K_ENUM && (fieldDef.v as readonly unknown[]).includes(tag))
				) {
					return run(optDef, val, path, issues);
				}
			}
			push(issues, "invalid_union", [...path, disc], {
				errors: [],
				note: "No matching discriminator",
				discriminator: disc,
				options: discriminatorValues(opts, disc),
			});
			return val;
		}
		case K_UNION: {
			const opts = def.options!;
			const branchErrors: SchemaIssue[][] = [];
			let matchedBranch: SchemaIssue[] | undefined;
			let matchedCount = 0;
			for (let i = 0; i < opts.length; i++) {
				const sub: SchemaIssue[] = [];
				const res = run(opts[i].def, val, path, sub);
				if (sub.length === 0) return res;
				branchErrors.push(sub);
				let rootTypeMismatch = false;
				for (let j = 0; j < sub.length; j++) {
					if (sub[j].code === "invalid_type" && sub[j].path.length === path.length) {
						rootTypeMismatch = true;
						break;
					}
				}
				if (!rootTypeMismatch) {
					matchedBranch = sub;
					matchedCount++;
				}
			}
			if (matchedCount === 1 && matchedBranch) {
				issues.push(...matchedBranch);
			} else {
				push(issues, "invalid_union", path, { errors: branchErrors });
			}
			return val;
		}
		default:
			return val;
	}
}

export class Schema<T> {
	_d: BaseDef | null;
	_f?: () => Schema<T>;
	declare readonly _type: T;
	constructor(def: BaseDef | null, fn?: () => Schema<T>) {
		this._d = def;
		this._f = fn;
	}
	get def(): BaseDef {
		return (this._d ??= this._f!().def);
	}
	get shape(): Shape {
		return this.def.s!;
	}
	check(...checks: Check[]): Schema<T> {
		const d = this.def;
		return new Schema<T>({ ...d, c: d.c ? [...d.c, ...checks] : checks });
	}
	safeParse(input: unknown): SafeParseResult<T> {
		const issues: SchemaIssue[] = [];
		const data = run(this.def, input, [], issues);
		return issues.length === 0
			? { success: true, data: data as T }
			: { success: false, error: new SchemaError(issues) };
	}
	parse(input: unknown): T {
		const issues: SchemaIssue[] = [];
		const data = run(this.def, input, [], issues);
		if (issues.length > 0) throw new SchemaError(issues);
		return data as T;
	}
}

export interface ObjectSchema<S extends Shape, T = InferShape<S>> extends Schema<T> {
	readonly shape: S;
}

export interface UnionSchema<O extends readonly Schema<any>[]> extends Schema<O[number]["_type"]> {
	readonly def: BaseDef & { readonly options: O };
}

type OptionalKeys<S extends Shape> = {
	[K in keyof S]: undefined extends S[K]["_type"] ? K : never;
}[keyof S];
type RequiredKeys<S extends Shape> = Exclude<keyof S, OptionalKeys<S>>;
type Prettify<T> = { [K in keyof T]: T[K] } & {};
type InferShape<S extends Shape> = Prettify<
	{ [K in RequiredKeys<S>]: S[K]["_type"] } &
	{ [K in OptionalKeys<S>]?: S[K]["_type"] }
>;

export type infer<T extends Schema<any>> = T["_type"];

let sStr: Schema<string> | undefined;
let sNum: Schema<number> | undefined;
let sBool: Schema<boolean> | undefined;
let sAny: Schema<any> | undefined;
let sUrl: (Schema<string> & Check) | undefined;
let sDate: Schema<string> | undefined;
let cTrim: Check | undefined;
let cInt: Check | undefined;
let cPos: Check | undefined;
let cNonneg: Check | undefined;

export function trim(): Check { return (cTrim ??= [0]); }
export function minLength(n: number): Check { return [1, n]; }
export function maxLength(n: number): Check { return [2, n]; }
export function url(): Schema<string> & Check {
	return (sUrl ??= Object.assign(new Schema<string>({ k: K_STR, c: [[3]] }), { 0: 3 as const }) as Schema<string> & Check);
}
export function isoDate(): Schema<string> { return (sDate ??= new Schema<string>({ k: K_STR, c: [[4]] })); }
export const iso = { date: isoDate };
export function int(): Check { return (cInt ??= [5]); }
export function positive(): Check { return (cPos ??= [6]); }
export function nonnegative(): Check { return (cNonneg ??= [7]); }
export function maximum(n: number): Check { return [8, n]; }
export function length(n: number): Check { return [9, n]; }

export function string(): Schema<string> { return (sStr ??= new Schema<string>({ k: K_STR })); }
export function number(): Schema<number> { return (sNum ??= new Schema<number>({ k: K_NUM })); }
export function boolean(): Schema<boolean> { return (sBool ??= new Schema<boolean>({ k: K_BOOL })); }
export function unknown(): Schema<unknown> { return (sAny ??= new Schema<any>({ k: K_ANY })); }
export function any(): Schema<any> { return (sAny ??= new Schema<any>({ k: K_ANY })); }
export function literal<const V extends string | number | boolean>(v: V): Schema<V> { return new Schema<V>({ k: K_LIT, v }); }
export function _enum<const V extends readonly [string, ...string[]]>(v: V): Schema<V[number]> { return new Schema<V[number]>({ k: K_ENUM, v }); }
export { _enum as enum };
export function optional<T>(i: Schema<T>): Schema<T | undefined> { return new Schema<T | undefined>({ k: K_OPT, i }); }
export function nullable<T>(i: Schema<T>): Schema<T | null> { return new Schema<T | null>({ k: K_NULL, i }); }
export function _default<T>(i: Schema<T>, d: T): Schema<T> { return new Schema<T>({ k: K_DEF, i, d }); }
export function array<T>(i: Schema<T>): Schema<T[]> { return new Schema<T[]>({ k: K_ARR, i }); }
export function object<S extends Shape>(s: S): ObjectSchema<S> { return new Schema({ k: K_OBJ, s, st: false }) as ObjectSchema<S>; }
export function strictObject<S extends Shape>(s: S): ObjectSchema<S> { return new Schema({ k: K_OBJ, s, st: true }) as ObjectSchema<S>; }
export function extend<S extends Shape, E extends Shape>(
	base: ObjectSchema<S, any>,
	extra: E,
): ObjectSchema<Omit<S, keyof E> & E> {
	const d = base.def;
	return new Schema({ k: K_OBJ, s: { ...d.s, ...extra }, st: Boolean(d.st), ca: d.ca }) as ObjectSchema<Omit<S, keyof E> & E>;
}
export function omit<S extends Shape, M extends Partial<Record<keyof S, true>>>(
	base: ObjectSchema<S, any>,
	mask: M,
): ObjectSchema<Omit<S, keyof M>> {
	const d = base.def;
	const next: Shape = {};
	for (const k in d.s) {
		if (!hasOwn.call(mask, k)) next[k] = d.s[k];
	}
	return new Schema({ k: K_OBJ, s: next, st: Boolean(d.st), ca: d.ca }) as ObjectSchema<Omit<S, keyof M>>;
}
export function catchall<S extends Shape, C>(
	base: ObjectSchema<S, any>,
	ca: Schema<C>,
): ObjectSchema<S, InferShape<S> & Record<string, C>> {
	return new Schema({ k: K_OBJ, s: base.shape, st: false, ca }) as ObjectSchema<S, InferShape<S> & Record<string, C>>;
}
export function discriminatedUnion<const O extends readonly [ObjectSchema<any, any>, ...ObjectSchema<any, any>[]]>(
	disc: string,
	options: O,
): UnionSchema<O> {
	return new Schema({ k: K_DUNION, disc, options }) as UnionSchema<O>;
}
export function union<const O extends readonly [Schema<any>, ...Schema<any>[]]>(
	options: O,
): UnionSchema<O> {
	return new Schema({ k: K_UNION, options }) as UnionSchema<O>;
}
export function lazy<S extends Schema<any>>(fn: () => S): S {
	return new Schema(null, fn) as S;
}
