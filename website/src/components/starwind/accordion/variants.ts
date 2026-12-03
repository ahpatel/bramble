import { tv } from "tailwind-variants";

export const accordion = tv({ base: "starwind-accordion" });

export const accordionContent = tv({
  base: [
    "starwind-accordion-content",
    "transform-gpu overflow-hidden",
    "data-[state=closed]:animate-accordion-up data-[state=closed]:h-0",
    "data-[state=open]:animate-accordion-down",
  ],
});

export const accordionItem = tv({
  base: "starwind-accordion-item border-b last:border-b-0",
});

export const accordionTrigger = tv({
  base: [
    "starwind-accordion-trigger peer",
    "flex flex-1 items-center rounded-md py-4",
    "hover:text-muted-foreground text-left font-medium transition-all",
    // The whole row toggles, chevron included; the copy button sits above it.
    "after:absolute after:inset-0",
    "focus-visible:border-outline focus-visible:ring-outline/50 outline-none focus-visible:ring-3",
  ],
});

export const accordionCopy = tv({
  base: [
    "starwind-accordion-copy group",
    "relative z-10 shrink-0 rounded-md p-2 text-muted-foreground transition-colors hover:text-foreground",
    "focus-visible:ring-outline/50 outline-none focus-visible:ring-3",
  ],
});
