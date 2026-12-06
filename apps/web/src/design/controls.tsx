import {
  Button as UiButton,
  Label,
  buttonVariants,
  Select as UiSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  cn,
} from "@agentflow/ui";
import { Loader2 } from "lucide-react";
import {
  forwardRef,
  useId,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
import { Tooltip } from "./overlays.js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: "sm" | "md";
  loading?: boolean;
  icon?: ReactNode;
}

const variantMap = { primary: "default", secondary: "outline", ghost: "ghost", danger: "destructive" } as const;

function buttonExtras(variant: ButtonVariant, size: "sm" | "md"): string {
  return cn(
    "gap-1.5 rounded-lg font-medium shadow-none no-underline hover:no-underline [&_svg:not([class*='size-'])]:size-4",
    size === "sm" ? "h-7 px-2.5 text-xs" : "h-8 px-3 text-[13px]",
    variant === "secondary" && "border-border bg-background hover:bg-accent",
  );
}

/** Button styling for links (react-router <Link>, anchors) that act as buttons. */
export function buttonClass(variant: ButtonVariant = "secondary", size: "sm" | "md" = "md", className?: string): string {
  return cn(buttonVariants({ variant: variantMap[variant] }), buttonExtras(variant, size), className);
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "secondary", size = "md", loading = false, icon, children, className = "", disabled, type = "button", ...rest },
  ref,
) {
  return (
    <UiButton
      ref={ref}
      type={type}
      variant={variantMap[variant]}
      className={cn(buttonExtras(variant, size), className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Loader2 className="animate-spin" aria-hidden="true" /> : icon}
      {children && <span>{children}</span>}
    </UiButton>
  );
});

/** Icon-only button. The label is both the accessible name and a tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; size?: "sm" | "md" }>(
  function IconButton({ label, children, className = "", size = "md", type = "button", ...rest }, ref) {
    return (
      <Tooltip content={label}>
        <UiButton
          ref={ref}
          type={type}
          variant="ghost"
          size="icon"
          className={cn("rounded-lg text-muted-foreground hover:text-foreground [&_svg:not([class*='size-'])]:size-4", size === "sm" ? "size-7" : "size-8", className)}
          aria-label={label}
          {...rest}
        >
          {children}
        </UiButton>
      </Tooltip>
    );
  },
);

export function Field({
  label, htmlFor, help, error, children, action,
}: { label: ReactNode; htmlFor: string; help?: ReactNode; error?: ReactNode; children: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={htmlFor} className="text-[13px] font-medium">{label}</Label>
        {action}
      </div>
      {children}
      {error
        ? <span className="text-xs text-destructive" role="alert">{error}</span>
        : help ? <span className="text-xs text-muted-foreground">{help}</span> : null}
    </div>
  );
}

const fieldFrame =
  "rounded-lg border border-input bg-background text-[13px] transition-[border-color,box-shadow] hover:border-border-strong";
const fieldFocus = "focus-within:border-foreground focus-within:ring-[3px] focus-within:ring-ring/10";

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { leading?: ReactNode; trailing?: ReactNode; invalid?: boolean }>(
  function Input({ leading, trailing, invalid, className = "", ...rest }, ref) {
    return (
      <div
        className={cn(
          "flex h-8 items-center gap-2 px-2.5",
          fieldFrame,
          fieldFocus,
          invalid && "border-destructive",
          className,
        )}
      >
        {leading && <span className="flex text-muted-foreground [&_svg]:size-4" aria-hidden="true">{leading}</span>}
        {/* The frame draws one focus ring for the whole control, so the input itself draws none. */}
        <input
          ref={ref}
          aria-invalid={invalid || undefined}
          className="h-full min-w-0 flex-1 bg-transparent outline-none placeholder:text-muted-foreground focus-visible:outline-none"
          {...rest}
        />
        {trailing && <span className="flex shrink-0 items-center">{trailing}</span>}
      </div>
    );
  },
);

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean; mono?: boolean }>(
  function Textarea({ invalid, mono, className = "", ...rest }, ref) {
    return (
      <textarea
        ref={ref}
        className={cn(
          "min-h-24 w-full resize-y px-3 py-2 leading-relaxed outline-none placeholder:text-muted-foreground focus-visible:outline-none",
          fieldFrame,
          "focus:border-foreground focus:ring-[3px] focus:ring-ring/10",
          mono && "font-mono text-xs",
          invalid && "border-destructive",
          className,
        )}
        aria-invalid={invalid || undefined}
        {...rest}
      />
    );
  },
);

export interface SelectOption { value: string; label: ReactNode; disabled?: boolean }

/** Accessible select (Radix via shadcn): keyboard navigation, typeahead and screen-reader semantics included. */
export function Select({
  id, value, onChange, options, placeholder, label, size = "md", disabled,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  /** Accessible name when there is no visible <label htmlFor>. */
  label?: string;
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  const generated = useId();
  return (
    <UiSelect value={value} onValueChange={onChange} disabled={disabled ?? false}>
      <SelectTrigger
        id={id ?? generated}
        aria-label={label}
        size="sm"
        className={cn(
          "min-w-32 gap-2 rounded-lg border-input bg-background text-[13px] shadow-none hover:border-border-strong",
          size === "sm" ? "data-[size=sm]:h-7" : "data-[size=sm]:h-8",
        )}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper" sideOffset={4} className="rounded-xl">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} disabled={option.disabled ?? false} className="rounded-md text-[13px]">
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </UiSelect>
  );
}

export function SegmentedControl<T extends string>({
  value, onChange, options, label,
}: { value: T; onChange: (value: T) => void; options: ReadonlyArray<{ value: T; label: ReactNode; help?: ReactNode }>; label: string }) {
  const name = useId();
  return (
    <div className="inline-flex flex-wrap gap-1 rounded-xl border border-border bg-muted/60 p-1" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <label
          key={option.value}
          className={cn(
            "relative flex cursor-pointer flex-col gap-0.5 rounded-lg px-3 py-1.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
            value === option.value && "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/8%)] ring-1 ring-border",
          )}
        >
          <input className="sr-only" type="radio" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} />
          <span className="font-medium">{option.label}</span>
          {option.help && <span className="text-xs text-muted-foreground">{option.help}</span>}
        </label>
      ))}
    </div>
  );
}
