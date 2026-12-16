/** Colour parsing, luminance and compositing for computed CSS colours.
 *
 * A computed colour keeps the space the page wrote it in: Tailwind's `oklch(0.97 0 0)` comes back
 * as that, not as `rgb(245, 245, 245)`. Parsing the functional forms here avoids a canvas and keeps
 * alpha for compositing; every space is converted to sRGB channels (0–255) and alpha (0–1). */

export interface Rgba {
	r: number;
	g: number;
	b: number;
	a: number;
}

type Mat3 = readonly [number, number, number, number, number, number, number, number, number];

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const linear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gamma = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

const a98 = (c: number): number => Math.sign(c) * Math.abs(c) ** (563 / 256);
const prophoto = (c: number): number => {
	const abs = Math.abs(c);
	return abs <= 16 / 512 ? c / 16 : Math.sign(c) * abs ** 1.8;
};
const rec2020 = (c: number): number => {
	const abs = Math.abs(c);
	return abs < 0.0812428582986315
		? c / 4.5
		: Math.sign(c) * ((abs + 0.09929682680944 - 1) / 0.09929682680944) ** (1 / 0.45);
};

// CSS Color 4's matrices between linear-light spaces and XYZ (D65 unless named), with the Bradford
// adaptation for the D50 spaces (Lab, ProPhoto).
const XYZ_TO_SRGB: Mat3 = [
	3.2409699419045226, -1.537383177570094, -0.4986107602930034, -0.9692436362808796,
	1.8759675015077202, 0.04155505740717559, 0.05563007969699366, -0.20397695888897652,
	1.0569715142428786,
];
const P3_TO_XYZ: Mat3 = [
	0.4865709486482162, 0.26566769316909306, 0.1982172852343625, 0.2289745640697488,
	0.6917385218365064, 0.079286914093745, 0, 0.04511338185890264, 1.043944368900976,
];
const A98_TO_XYZ: Mat3 = [
	0.5766690429101305, 0.1855582379065463, 0.1882286462349947, 0.29734497525053605,
	0.6273635662554661, 0.07529145849399788, 0.02703136138641234, 0.07068885253582723,
	0.9913375368376388,
];
const PROPHOTO_TO_XYZ_D50: Mat3 = [
	0.7977604896723027, 0.13518583717574031, 0.0313493495815248, 0.2880711282292934,
	0.7118432178101014, 0.00008565396060525902, 0, 0, 0.8251046025104601,
];
const REC2020_TO_XYZ: Mat3 = [
	0.6369580483012914, 0.14461690358620832, 0.1688809751641721, 0.2627002120112671,
	0.6779980715188708, 0.05930171646986196, 0, 0.028072693049087428, 1.060985057710791,
];
const D50_TO_D65: Mat3 = [
	0.9554734527042182, -0.023098536874261423, 0.0632593086610217, -0.028369706963208136,
	1.0099954580058226, 0.021041398966943008, 0.012314001688319899, -0.020507696433477912,
	1.3303659366080753,
];
const D50: readonly [number, number, number] = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];

function mul(m: Mat3, v: readonly [number, number, number]): [number, number, number] {
	return [
		m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
		m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
		m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
	];
}

function fromLinear(lin: readonly [number, number, number], a: number): Rgba {
	return {
		r: gamma(clamp01(lin[0])) * 255,
		g: gamma(clamp01(lin[1])) * 255,
		b: gamma(clamp01(lin[2])) * 255,
		a,
	};
}

function hex(value: string): Rgba | null {
	const expand = (s: string) => Number.parseInt(s.length === 1 ? s + s : s, 16);
	if (value.length === 3 || value.length === 4) {
		return {
			r: expand(value[0]!),
			g: expand(value[1]!),
			b: expand(value[2]!),
			a: value.length === 4 ? expand(value[3]!) / 255 : 1,
		};
	}
	if (value.length === 6 || value.length === 8) {
		return {
			r: expand(value.slice(0, 2)),
			g: expand(value.slice(2, 4)),
			b: expand(value.slice(4, 6)),
			a: value.length === 8 ? expand(value.slice(6, 8)) / 255 : 1,
		};
	}
	return null;
}

/** One channel, in its function's range; `none` is zero and a percentage is of that range. */
function channel(raw: string | undefined, range: number): number | null {
	if (raw === undefined) return null;
	if (raw === "none") return 0;
	const n = raw.endsWith("%") ? (Number.parseFloat(raw) / 100) * range : Number.parseFloat(raw);
	return Number.isFinite(n) ? n : null;
}

function alpha(raw: string | undefined): number | null {
	if (raw === undefined) return 1;
	if (raw === "none") return 0;
	const n = raw.endsWith("%") ? Number.parseFloat(raw) / 100 : Number.parseFloat(raw);
	return Number.isFinite(n) ? clamp01(n) : null;
}

/** Parse a computed CSS colour into sRGB channels and alpha, or null when it is not a colour. */
export function parseColor(value: string): Rgba | null {
	const text = value.trim().toLowerCase();
	if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
	if (text.startsWith("#")) return /^#[0-9a-f]+$/.test(text) ? hex(text.slice(1)) : null;
	const m = /^(rgba?|color|oklab|oklch|lab|lch)\(([^()]*)\)$/.exec(text);
	if (!m) return null;
	const fn = m[1]!;
	const parts = m[2]!.split("/");
	if (parts.length > 2) return null;
	const args = (parts[0] ?? "")
		.trim()
		.split(/[\s,]+/)
		.filter(Boolean);
	const slashAlpha = parts[1]?.trim();
	const alphaAt = (index: number) => alpha(slashAlpha ?? args[index]);

	if (fn === "rgb" || fn === "rgba") {
		const r = channel(args[0], 255);
		const g = channel(args[1], 255);
		const b = channel(args[2], 255);
		const a = alphaAt(3);
		if (r === null || g === null || b === null || a === null) return null;
		return {
			r: Math.min(255, Math.max(0, r)),
			g: Math.min(255, Math.max(0, g)),
			b: Math.min(255, Math.max(0, b)),
			a,
		};
	}

	const a = alphaAt(fn === "color" ? 4 : 3);
	if (a === null) return null;

	if (fn === "color") {
		const space = args[0];
		const c1 = channel(args[1], 1);
		const c2 = channel(args[2], 1);
		const c3 = channel(args[3], 1);
		if (!space || c1 === null || c2 === null || c3 === null) return null;
		const c: [number, number, number] = [c1, c2, c3];
		if (space === "srgb") return fromLinear([linear(c1), linear(c2), linear(c3)], a);
		if (space === "srgb-linear") return fromLinear(c, a);
		if (space === "display-p3")
			return fromLinear(mul(XYZ_TO_SRGB, mul(P3_TO_XYZ, [linear(c1), linear(c2), linear(c3)])), a);
		if (space === "a98-rgb")
			return fromLinear(mul(XYZ_TO_SRGB, mul(A98_TO_XYZ, [a98(c1), a98(c2), a98(c3)])), a);
		if (space === "prophoto-rgb") {
			const xyz = mul(PROPHOTO_TO_XYZ_D50, [prophoto(c1), prophoto(c2), prophoto(c3)]);
			return fromLinear(mul(XYZ_TO_SRGB, mul(D50_TO_D65, xyz)), a);
		}
		if (space === "rec2020")
			return fromLinear(
				mul(XYZ_TO_SRGB, mul(REC2020_TO_XYZ, [rec2020(c1), rec2020(c2), rec2020(c3)])),
				a,
			);
		if (space === "xyz" || space === "xyz-d65") return fromLinear(mul(XYZ_TO_SRGB, c), a);
		if (space === "xyz-d50") return fromLinear(mul(XYZ_TO_SRGB, mul(D50_TO_D65, c)), a);
		return null;
	}

	if (fn === "oklab" || fn === "oklch") {
		const L = channel(args[0], 1);
		let aAxis: number | null;
		let bAxis: number | null;
		if (fn === "oklab") {
			aAxis = channel(args[1], 0.4);
			bAxis = channel(args[2], 0.4);
		} else {
			const C = channel(args[1], 0.4);
			const H = channel(args[2], 360);
			if (C === null || H === null) return null;
			const rad = (H * Math.PI) / 180;
			aAxis = C * Math.cos(rad);
			bAxis = C * Math.sin(rad);
		}
		if (L === null || aAxis === null || bAxis === null) return null;
		const l_ = L + 0.3963377774 * aAxis + 0.2158037573 * bAxis;
		const m_ = L - 0.1055613458 * aAxis - 0.0638541728 * bAxis;
		const s_ = L - 0.0894841775 * aAxis - 1.291485548 * bAxis;
		const l = l_ ** 3;
		const m = m_ ** 3;
		const s = s_ ** 3;
		return fromLinear(
			[
				4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
				-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
				-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
			],
			a,
		);
	}

	if (fn === "lab" || fn === "lch") {
		const L = channel(args[0], 100);
		let aAxis: number | null;
		let bAxis: number | null;
		if (fn === "lab") {
			aAxis = channel(args[1], 125);
			bAxis = channel(args[2], 125);
		} else {
			const C = channel(args[1], 150);
			const H = channel(args[2], 360);
			if (C === null || H === null) return null;
			const rad = (H * Math.PI) / 180;
			aAxis = C * Math.cos(rad);
			bAxis = C * Math.sin(rad);
		}
		if (L === null || aAxis === null || bAxis === null) return null;
		const fy = (L + 16) / 116;
		const fx = fy + aAxis / 500;
		const fz = fy - bAxis / 200;
		const inv = (t: number) => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
		const xyz: [number, number, number] = [D50[0] * inv(fx), D50[1] * inv(fy), D50[2] * inv(fz)];
		return fromLinear(mul(XYZ_TO_SRGB, mul(D50_TO_D65, xyz)), a);
	}
	return null;
}

/** Relative luminance (WCAG) of a colour, from 0 for black to 1 for white. */
export function luminance(color: Rgba): number {
	const channel = (v: number) => {
		const s = clamp01(v / 255);
		return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
}

/** The luminance at which black and white contrast alike with a colour: (Y + 0.05)² = 0.05 × 1.05. */
const EVEN_CONTRAST = Math.sqrt(0.05 * 1.05) - 0.05;

/** True for a colour black reads better on than white: the one light/dark cutoff for ink and menus. */
export function isLightColor(color: Rgba): boolean {
	return luminance(color) > EVEN_CONTRAST;
}

/** Composite a translucent layer over one beneath it. */
export function over(fg: Rgba, bg: Rgba): Rgba {
	const a = fg.a + bg.a * (1 - fg.a);
	if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
	const k = bg.a * (1 - fg.a);
	return {
		r: (fg.r * fg.a + bg.r * k) / a,
		g: (fg.g * fg.a + bg.g * k) / a,
		b: (fg.b * fg.a + bg.b * k) / a,
		a,
	};
}
