type Decimal = Readonly<{ coefficient: bigint; scale: number }>;

const POW10_TABLE: readonly bigint[] = [
	1n,
	10n,
	100n,
	1000n,
	10000n,
	100000n,
	1000000n,
	10000000n,
	100000000n,
];

function powerOfTen(exponent: number): bigint {
	return exponent < POW10_TABLE.length
		? POW10_TABLE[exponent]
		: 10n ** BigInt(exponent);
}

function parseDecimal(value: string): Decimal {
	const len = value.length;
	if (len === 0) {
		throw new Error("Inventory quantity is not an exact decimal.");
	}
	let start = 0;
	const negative = value.charCodeAt(0) === 45;
	if (negative) {
		start = 1;
		if (len === 1) {
			throw new Error("Inventory quantity is not an exact decimal.");
		}
	}
	let dot = -1;
	for (let p = start; p < len; p++) {
		const code = value.charCodeAt(p);
		if (code === 46) {
			if (dot !== -1 || p === start || p === len - 1) {
				throw new Error("Inventory quantity is not an exact decimal.");
			}
			dot = p;
		} else if (code < 48 || code > 57) {
			throw new Error("Inventory quantity is not an exact decimal.");
		}
	}
	if (dot === -1) {
		const coefficient = BigInt(start === 0 ? value : value.slice(start));
		return {
			coefficient: negative && coefficient !== 0n ? -coefficient : coefficient,
			scale: 0,
		};
	}
	const scale = len - 1 - dot;
	const coefficient = BigInt(value.slice(start, dot) + value.slice(dot + 1));
	return {
		coefficient: negative && coefficient !== 0n ? -coefficient : coefficient,
		scale,
	};
}

function formatDecimal(coefficient: bigint, scale: number): string {
	if (coefficient === 0n) return "0";
	const negative = coefficient < 0n;
	const absolute = negative ? -coefficient : coefficient;
	if (scale === 0) {
		return negative ? `-${absolute}` : `${absolute}`;
	}
	let digits = absolute.toString();
	if (digits.length <= scale) {
		digits = "0".repeat(scale + 1 - digits.length) + digits;
	}
	const split = digits.length - scale;
	let end = digits.length;
	while (end > split && digits.charCodeAt(end - 1) === 48) {
		end--;
	}
	const prefix = negative ? "-" : "";
	if (end === split) return prefix + digits.slice(0, split);
	return `${prefix}${digits.slice(0, split)}.${digits.slice(split, end)}`;
}

function combineExactDecimals(
	left: string,
	right: string,
	sign: 1 | -1,
): string {
	const a = parseDecimal(left);
	const b = parseDecimal(right);
	if (a.scale === b.scale) {
		const rhs = sign === 1 ? b.coefficient : -b.coefficient;
		return formatDecimal(a.coefficient + rhs, a.scale);
	}
	const scale = a.scale > b.scale ? a.scale : b.scale;
	const leftCoeff =
		a.scale === scale
			? a.coefficient
			: a.coefficient * powerOfTen(scale - a.scale);
	const rightCoeff =
		b.scale === scale
			? b.coefficient
			: b.coefficient * powerOfTen(scale - b.scale);
	return formatDecimal(
		sign === 1 ? leftCoeff + rightCoeff : leftCoeff - rightCoeff,
		scale,
	);
}

export function multiplyExactDecimal(left: string, right: string): string {
	const a = parseDecimal(left);
	const b = parseDecimal(right);
	return formatDecimal(a.coefficient * b.coefficient, a.scale + b.scale);
}

export function addExactDecimal(left: string, right: string): string {
	return combineExactDecimals(left, right, 1);
}

export function subtractExactDecimal(left: string, right: string): string {
	return combineExactDecimals(left, right, -1);
}

export function compareExactDecimal(left: string, right: string): -1 | 0 | 1 {
	const a = parseDecimal(left);
	const b = parseDecimal(right);
	let leftCoeff = a.coefficient;
	let rightCoeff = b.coefficient;
	if (a.scale !== b.scale) {
		if (a.scale > b.scale) {
			rightCoeff *= powerOfTen(a.scale - b.scale);
		} else {
			leftCoeff *= powerOfTen(b.scale - a.scale);
		}
	}
	return leftCoeff < rightCoeff ? -1 : leftCoeff > rightCoeff ? 1 : 0;
}
