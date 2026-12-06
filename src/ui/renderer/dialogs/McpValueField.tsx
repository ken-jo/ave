import type { ComponentProps } from "react";
import { Input } from "../../../components/ui/input.js";
import { Label } from "../../../components/ui/label.js";

export const MCP_FIELD_LABEL_MAX_CHARS = 96;

type McpValueFieldProps = Pick<ComponentProps<typeof Input>, "id" | "disabled" | "maxLength" | "value"> & {
  "data-testid": string;
  label: string;
  caption: string;
  description?: string;
  onValueChange: (value: string) => void;
};

export function McpValueField({ label, caption, description, onValueChange, ...input }: McpValueFieldProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={input.id}>
        <span className="break-all">{label}</span>
        <span className="ml-2 text-micro font-normal text-muted-foreground">{caption}</span>
      </Label>
      {description !== undefined && <p className="text-micro text-muted-foreground">{description}</p>}
      <Input {...input} autoComplete="off" onChange={(event) => onValueChange(event.target.value)} />
    </div>
  );
}
