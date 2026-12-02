import {
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useLayoutEffect,
	useReducer,
	useState,
} from "react";
import type { DisplaySettings } from "../../adapters/shell";
import { useCan, usePlatform } from "../../context/PlatformContext";
import {
	applyDisplay,
	browserTextScale,
	CONTRAST_KEY,
	type ContrastSetting,
	cacheSystemDisplay,
	isTextLarge,
	readContrast,
	readSystemDisplay,
	readTextSize,
	resolveDisplay,
	stepTextSize,
	TEXT_SIZE_KEY,
	type TextSize,
	writeContrast,
	writeTextSize,
} from "../display";

interface DisplayContextValue {
	textSize: TextSize;
	setTextSize: (size: TextSize) => void;
	/** What "System" means for text right now, for the Settings row ("System (135%)"). */
	systemScale: number;
	/** The text scale in effect, from the setting or the system. */
	scale: number;
	contrast: ContrastSetting;
	setContrast: (setting: ContrastSetting) => void;
	/** Whether the OS or the browser asks for more contrast, for the Settings row. */
	systemContrast: boolean;
}

const DisplayContext = createContext<DisplayContextValue | null>(null);

// The media queries the page follows as well as the OS's report.
const QUERIES = [
	"(prefers-contrast: more)",
	"(prefers-reduced-transparency: reduce)",
	"(prefers-reduced-motion: reduce)",
];

/** Applies the Text size and Increase contrast settings, and the OS's display settings, to every
 * screen under it. Mount above anything that paints. */
export function DisplayProvider({ children }: { children: ReactNode }) {
	const { shell } = usePlatform();
	const keys = useCan("textSizeKeys");
	const [textSize, setTextSizeState] = useState<TextSize>(readTextSize);
	const [contrast, setContrastState] = useState<ContrastSetting>(readContrast);
	const [system, setSystem] = useState<DisplaySettings>(readSystemDisplay);
	// Bumped when a media query changes, which resolveDisplay reads itself.
	const [mediaVersion, mediaChanged] = useReducer((n: number) => n + 1, 0);

	const state = resolveDisplay(textSize, contrast, system);
	const { scale, contrastMore, boldText, reduceTransparency, reduceMotion } = state;
	const systemContrast = resolveDisplay(textSize, "system", system).contrastMore;

	// Before paint, so the first frame is already right.
	// biome-ignore lint/correctness/useExhaustiveDependencies: mediaVersion re-reads the queries.
	useLayoutEffect(
		() => applyDisplay({ scale, contrastMore, boldText, reduceTransparency, reduceMotion }),
		[scale, contrastMore, boldText, reduceTransparency, reduceMotion, mediaVersion],
	);

	useEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const lists = QUERIES.map((q) => window.matchMedia(q));
		for (const list of lists) list.addEventListener("change", mediaChanged);
		return () => {
			for (const list of lists) list.removeEventListener("change", mediaChanged);
		};
	}, []);

	useEffect(() => {
		const report = (settings: DisplaySettings) => {
			cacheSystemDisplay(settings);
			setSystem(readSystemDisplay());
		};
		if (shell.onDisplaySettings) return shell.onDisplaySettings(report);
		// No OS report: the browser's font size is the system's. Read fresh, since it may have
		// changed since the last cached value (the popup reopens on every use).
		report({ textScale: browserTextScale() });
	}, [shell]);

	useEffect(() => {
		shell.shareTextSize?.(textSize === "system" ? null : textSize);
	}, [shell, textSize]);

	// Another window of the app changed a setting: the extension's pop-out, or the desktop's Quick
	// Access.
	useEffect(() => {
		const onStorage = (e: StorageEvent) => {
			if (e.key === TEXT_SIZE_KEY || e.key === null) setTextSizeState(readTextSize());
			if (e.key === CONTRAST_KEY || e.key === null) setContrastState(readContrast());
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, []);

	const setTextSize = (size: TextSize) => {
		setTextSizeState(size);
		writeTextSize(size);
	};
	const setContrast = (setting: ContrastSetting) => {
		setContrastState(setting);
		writeContrast(setting);
	};

	useEffect(() => {
		if (!keys) return;
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
			// "=" is plus without Shift on most layouts, as in every browser.
			const direction =
				e.key === "+" || e.key === "=" ? 1 : e.key === "-" ? -1 : e.key === "0" ? 0 : null;
			if (direction === null) return;
			e.preventDefault();
			const next = stepTextSize(scale, direction);
			setTextSizeState(next);
			writeTextSize(next);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [keys, scale]);

	return (
		<DisplayContext.Provider
			value={{
				textSize,
				setTextSize,
				systemScale: system.textScale,
				scale,
				contrast,
				setContrast,
				systemContrast,
			}}
		>
			{children}
		</DisplayContext.Provider>
	);
}

export function useDisplay(): DisplayContextValue {
	const ctx = useContext(DisplayContext);
	if (!ctx) throw new Error("useDisplay called outside DisplayProvider");
	return ctx;
}

/** The text scale in effect, 1 outside a provider (a component rendered on its own in a test). */
export function useTextScale(): number {
	return useContext(DisplayContext)?.scale ?? 1;
}

/** Above the default size: names and values wrap instead of being cut off. Matches the
 * `text-large:` variant, for what CSS can't decide alone. */
export function useTextLarge(): boolean {
	return isTextLarge(useTextScale());
}
