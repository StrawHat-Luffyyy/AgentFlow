import {
  Dialog as UiDialog,
  DialogClose as UiDialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Tabs as UiTabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Toaster,
  Tooltip as UiTooltip,
  TooltipContent,
  TooltipProvider as UiTooltipProvider,
  TooltipTrigger,
  cn,
  toast as sonner,
} from "@agentflow/ui";
import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from "react";
import { useTheme } from "./theme.js";

/* ------------------------------------------------------------------ Tooltip */
export function Tooltip({ content, children, side = "top" }: { content: ReactNode; children: ReactElement; side?: "top" | "bottom" | "left" | "right" }) {
  return (
    <UiTooltip delayDuration={400}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side} sideOffset={6}>{content}</TooltipContent>
    </UiTooltip>
  );
}

export const TooltipProvider = UiTooltipProvider;

/* ------------------------------------------------------------------- Dialog */
export function Dialog({
  open, onOpenChange, title, description, children, footer, size = "md",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: "md" | "lg";
}) {
  return (
    <UiDialog open={open} onOpenChange={onOpenChange}>
      {/* Without a description, opt out of aria-describedby explicitly (Radix requirement). */}
      <DialogContent
        className={cn("gap-5 rounded-xl p-6", size === "lg" ? "sm:max-w-2xl" : "sm:max-w-md")}
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <DialogHeader>
          <DialogTitle className="text-base font-medium tracking-tight">{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children && <div className="text-[13px]">{children}</div>}
        {footer && <DialogFooter className="gap-2">{footer}</DialogFooter>}
      </DialogContent>
    </UiDialog>
  );
}

export const DialogClose = UiDialogClose;

/* --------------------------------------------------------------------- Tabs */
export function Tabs<T extends string>({
  value, onChange, tabs, label, children,
}: {
  value: T;
  onChange: (value: T) => void;
  tabs: ReadonlyArray<{ value: T; label: ReactNode; count?: number }>;
  label: string;
  children: ReactNode;
}) {
  return (
    <UiTabs value={value} onValueChange={(next) => onChange(next as T)} className="gap-0">
      <TabsList
        aria-label={label}
        className="h-auto w-full justify-start gap-4 overflow-x-auto rounded-none border-b border-border bg-transparent p-0"
      >
        {tabs.map((tab) => (
          <TabsTrigger
            key={tab.value}
            value={tab.value}
            className="relative h-9 flex-none rounded-none border-0 bg-transparent px-0 text-[13px] font-normal text-muted-foreground shadow-none after:absolute after:inset-x-0 after:-bottom-px after:h-px after:bg-transparent hover:text-foreground data-[state=active]:bg-transparent data-[state=active]:text-foreground data-[state=active]:shadow-none data-[state=active]:after:bg-foreground dark:data-[state=active]:bg-transparent"
          >
            {tab.label}
            {tab.count !== undefined && <span className="ml-1 font-mono text-[11px] tabular-nums text-muted-foreground">{tab.count}</span>}
          </TabsTrigger>
        ))}
      </TabsList>
      {children}
    </UiTabs>
  );
}

export function TabPanel({ value, children }: { value: string; children: ReactNode }) {
  return <TabsContent value={value} className="pt-4">{children}</TabsContent>;
}

/* -------------------------------------------------------------------- Toast */
type ToastTone = "success" | "danger" | "info";

interface ToastItem { tone: ToastTone; title: string; description?: string }
interface ToastApi { show: (toast: ToastItem) => void }

const ToastContext = createContext<ToastApi | null>(null);

/** Toasts go through Sonner (its own aria-live region); the call-site API is unchanged. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const { resolved } = useTheme();
  const api = useMemo<ToastApi>(() => ({
    show: ({ tone, title, description }) => {
      const options = description ? { description } : {};
      if (tone === "success") sonner.success(title, options);
      else if (tone === "danger") sonner.error(title, options);
      else sonner.info(title, options);
    },
  }), []);
  return (
    <ToastContext.Provider value={api}>
      {children}
      <Toaster theme={resolved} position="bottom-right" closeButton duration={5_000} />
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const value = useContext(ToastContext);
  if (!value) throw new Error("useToast must be used inside ToastProvider");
  return value;
}
