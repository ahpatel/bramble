interface SectionProps {
	icon: React.ReactNode;
	title: string;
	children: React.ReactNode;
}

/** Titled card container for a group of Settings rows. */
export function Section({ icon, title, children }: SectionProps) {
	return (
		<div className="rounded-lg border border-border/50 bg-card/50 backdrop-blur-sm overflow-hidden">
			<div className="px-4 py-3 border-b border-border/50">
				<h3 className="text-sm flex items-center gap-2">
					{icon}
					{title}
				</h3>
			</div>
			<div className="p-4 space-y-4">{children}</div>
		</div>
	);
}

interface RowProps {
	icon: React.ReactNode;
	title: string;
	subtitle: string;
	children: React.ReactNode;
}

/**
 * Label/subtitle row with a right-aligned control slot. When large text leaves the label too little
 * room beside the control, the control moves under it and a select (the `w-44` wrapper) takes the
 * full width; the decorative icon goes, to give the words its width.
 */
export function Row({ icon, title, subtitle, children }: RowProps) {
	return (
		<div className="@container">
			<div className="flex items-center justify-between gap-3 @max-[19rem]:flex-col @max-[19rem]:items-stretch">
				<div className="flex items-start gap-3 min-w-0">
					<div className="icon-sized flex items-center justify-center w-9 h-9 rounded-lg bg-primary/10 shrink-0 @max-[19rem]:hidden">
						{icon}
					</div>
					<div className="min-w-0">
						<p className="text-sm">{title}</p>
						<p className="text-xs text-muted-foreground mt-0.5">{subtitle}</p>
					</div>
				</div>
				<div className="shrink-0 @max-[19rem]:[&>.w-44]:w-full">{children}</div>
			</div>
		</div>
	);
}

interface RowGroupProps {
	label: string;
	children: React.ReactNode;
}

/** Captioned group of rows inside a Section, for a section that splits into two concerns
 * (e.g. our own backup format vs other vendors'). h4 keeps the heading order under Section's h3. */
export function RowGroup({ label, children }: RowGroupProps) {
	return (
		<div className="space-y-4">
			<h4 className="text-2xs uppercase tracking-wide text-muted-foreground">{label}</h4>
			{children}
		</div>
	);
}
