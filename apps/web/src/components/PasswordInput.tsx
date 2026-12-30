import { Eye, EyeOff, Lock } from "lucide-react";
import { useState } from "react";
import { IconButton, Input } from "../design/index.js";

export function PasswordInput({ id, value, onChange, autoComplete, disabled = false, invalid = false }: {
  id: string; value: string; onChange: (value: string) => void; autoComplete: "current-password" | "new-password"; disabled?: boolean; invalid?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <Input id={id} type={revealed ? "text" : "password"} autoComplete={autoComplete} required
      className="h-9 pr-1" leading={<Lock size={16} />} value={value} disabled={disabled} invalid={invalid}
      onChange={(event) => onChange(event.target.value)}
      trailing={(
        <IconButton size="sm" label={revealed ? "Hide password" : "Show password"} onClick={() => setRevealed((shown) => !shown)}>
          {revealed ? <EyeOff size={16} /> : <Eye size={16} />}
        </IconButton>
      )} />
  );
}
