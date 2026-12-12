"use client";

import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

export interface Choice {
  value: string;
  label: string;
}

/** A labelled single choice (chamber, profession, specialty, reason). The label is the caller's FieldLabel, linked by `id`. */
export function ChoiceSelect({ id, value, onChange, options, placeholder, invalid, describedBy, labelledBy, disabled, size = "default", className }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  options: Choice[];
  placeholder: string;
  invalid?: boolean;
  describedBy?: string;
  /** When the label is not a <label for>, the id of the element that names the control. */
  labelledBy?: string;
  disabled?: boolean;
  /** "sm" is the 36px control of a toolbar or a table cell. */
  size?: "sm" | "default";
  className?: string;
}) {
  return (
    <Select items={options} value={value || null} onValueChange={(next) => onChange(typeof next === "string" ? next : "")} disabled={disabled}>
      <SelectTrigger id={id} size={size} aria-invalid={invalid || undefined} aria-describedby={describedBy} aria-labelledby={labelledBy} className={cn("w-full", className)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false}>
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value} className="min-h-10 text-sm">{option.label}</SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
