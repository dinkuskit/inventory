import assert from "node:assert/strict";
import test from "node:test";

import {
	addExactDecimal,
	compareExactDecimal,
	subtractExactDecimal,
} from "../../src/domain/exact-decimal.ts";

// Independent reference implementation matching the original regex + BigInt pipeline.
function refParse(value) {
	if (!/^-?\d+(?:\.\d+)?$/u.test(value)) {
		throw new Error("Inventory quantity is not an exact decimal.");
	}
	const negative = value.startsWith("-");
	const unsigned = negative ? value.slice(1) : value;
	const [whole, fraction = ""] = unsigned.split(".");
	const coefficient = BigInt(`${whole}${fraction}`);
	return {
		coefficient: negative ? -coefficient : coefficient,
		scale: fraction.length,
	};
}

function refFormat(decimal) {
	const negative = decimal.coefficient < 0n;
	const absolute = negative ? -decimal.coefficient : decimal.coefficient;
	if (decimal.scale === 0) {
		return `${negative ? "-" : ""}${absolute}`;
	}
	const digits = absolute.toString().padStart(decimal.scale + 1, "0");
	const whole = digits.slice(0, -decimal.scale);
	const fraction = digits.slice(-decimal.scale).replace(/0+$/u, "");
	const magnitude = fraction.length === 0 ? whole : `${whole}.${fraction}`;
	return absolute === 0n ? "0" : `${negative ? "-" : ""}${magnitude}`;
}

function refAdd(left, right) {
	const a = refParse(left);
	const b = refParse(right);
	const scale = Math.max(a.scale, b.scale);
	return refFormat({
		coefficient:
			a.coefficient * 10n ** BigInt(scale - a.scale) +
			b.coefficient * 10n ** BigInt(scale - b.scale),
		scale,
	});
}

function refSubtract(left, right) {
	const b = refParse(right);
	return refAdd(
		left,
		refFormat({ coefficient: -b.coefficient, scale: b.scale }),
	);
}

function refCompare(left, right) {
	const diff = refSubtract(left, right);
	if (diff === "0") return 0;
	return diff.startsWith("-") ? -1 : 1;
}

test("exact-decimal handles zero, -0, leading/trailing zeros, huge BigInt, and boundary carries", () => {
	const cases = [
		["0", "0"],
		["-0", "0"],
		["-0.000", "0.00"],
		["000.500", "0.50"],
		["-000.000", "-0.0"],
		["9007199254740993.1", "0.2"],
		["9007199254740993.1", "9007199254740993.09"],
		["0.9999", "0.0001"],
		["100", "100.0001"],
		["-0.005", "-0.005"],
		["1.00000000000000000001", "0.99999999999999999999"],
		[
			"1234567890123456789012345678901234567890.000000000001",
			"9876543210987654321098765432109876543210.999999999999",
		],
		["0.000000000000123", "-0.000000000000123"],
	];

	for (const [a, b] of cases) {
		assert.equal(addExactDecimal(a, b), refAdd(a, b));
		assert.equal(addExactDecimal(b, a), refAdd(b, a));
		assert.equal(subtractExactDecimal(a, b), refSubtract(a, b));
		assert.equal(subtractExactDecimal(b, a), refSubtract(b, a));
		assert.equal(compareExactDecimal(a, b), refCompare(a, b));
		assert.equal(compareExactDecimal(b, a), refCompare(b, a));
	}
});

test("exact-decimal rejects malformed, scientific, whitespace, and non-ASCII decimal strings", () => {
	const invalidInputs = [
		"",
		"-",
		"+1",
		"+0.5",
		".5",
		"-.5",
		"1.",
		"-1.",
		"1e5",
		"1E-3",
		" 1.0",
		"1.0 ",
		"1\n",
		"1_000",
		"1..2",
		"1.2.3",
		"--1",
		"NaN",
		"Infinity",
		"abc",
		"١",
	];
	for (const bad of invalidInputs) {
		assert.throws(() => addExactDecimal(bad, "1"), {
			message: "Inventory quantity is not an exact decimal.",
		});
		assert.throws(() => addExactDecimal("1", bad), {
			message: "Inventory quantity is not an exact decimal.",
		});
		assert.throws(() => subtractExactDecimal(bad, "1"), {
			message: "Inventory quantity is not an exact decimal.",
		});
		assert.throws(() => compareExactDecimal(bad, "1"), {
			message: "Inventory quantity is not an exact decimal.",
		});
	}
});

test("exact-decimal maintains 100% deterministic property parity over 1500 generated decimal pairs", () => {
	let state = 0x5eed1234;
	const nextUint = () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state;
	};
	const genDecimal = () => {
		const neg = nextUint() % 3 === 0 ? "-" : "";
		const leadZeros = "0".repeat(nextUint() % 3);
		const intDigits = String(nextUint() % 1_000_000_000);
		const fracLen = nextUint() % 15;
		if (fracLen === 0) return `${neg}${leadZeros}${intDigits}`;
		let frac = "";
		for (let i = 0; i < fracLen; i++) {
			frac += String(nextUint() % 10);
		}
		return `${neg}${leadZeros}${intDigits}.${frac}`;
	};

	for (let i = 0; i < 1500; i++) {
		const a = genDecimal();
		const b = genDecimal();
		assert.equal(addExactDecimal(a, b), refAdd(a, b));
		assert.equal(subtractExactDecimal(a, b), refSubtract(a, b));
		assert.equal(compareExactDecimal(a, b), refCompare(a, b));
	}
});
