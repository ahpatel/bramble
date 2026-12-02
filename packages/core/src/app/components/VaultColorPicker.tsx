import { useLingui } from "@lingui/react/macro";
import { useRef } from "react";
import { VAULT_COLORS, type VaultColor, vaultColorClass } from "../../vault/vault-colors";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

/** The eight vault colours as a row of swatches. */
export function VaultColorPicker({
	value,
	onChange,
}: {
	value: VaultColor | undefined;
	onChange: (color: VaultColor) => void;
}) {
	const { t } = useLingui();
	const names: Record<VaultColor, string> = {
		berry: t`Berry`,
		leaf: t`Leaf`,
		sky: t`Sky`,
		honey: t`Honey`,
		rust: t`Rust`,
		teal: t`Teal`,
		rose: t`Rose`,
		slate: t`Slate`,
	};
	const group = useRef<HTMLDivElement>(null);
	// One Tab stop, on the colour picked; the arrow keys move between them, as a radio group does.
	const focusable = value ?? VAULT_COLORS[0];
	const step = (from: VaultColor, by: number) => {
		const i = VAULT_COLORS.indexOf(from);
		const next = VAULT_COLORS[(i + by + VAULT_COLORS.length) % VAULT_COLORS.length]!;
		onChange(next);
		group.current?.querySelector<HTMLElement>(`[data-color="${next}"]`)?.focus();
	};
	return (
		<div
			ref={group}
			role="radiogroup"
			aria-label={t`Vault color`}
			className="flex flex-wrap gap-2.5"
		>
			{VAULT_COLORS.map((c) => (
				<Button
					key={c}
					variant="link"
					size="none"
					role="radio"
					data-color={c}
					aria-checked={value === c}
					aria-label={names[c]}
					title={names[c]}
					tabIndex={c === focusable ? 0 : -1}
					onClick={() => onChange(c)}
					onKeyDown={(e) => {
						const by =
							e.key === "ArrowRight" || e.key === "ArrowDown"
								? 1
								: e.key === "ArrowLeft" || e.key === "ArrowUp"
									? -1
									: 0;
						if (by === 0) return;
						e.preventDefault();
						step(c, by);
					}}
					// The colour is the choice, so a Windows contrast theme mustn't paint over it; the
					// ring it draws the chosen one with goes too, so that one gets an outline.
					className={cn(
						"w-7 h-7 rounded-full ring-offset-2 ring-offset-background transition-shadow forced-colors:forced-color-adjust-none",
						vaultColorClass(c).swatch,
						value === c
							? "ring-2 ring-foreground forced-colors:outline-2 forced-colors:outline-offset-2 forced-colors:outline-[CanvasText]"
							: "hover:ring-2 hover:ring-border",
					)}
				/>
			))}
		</div>
	);
}
