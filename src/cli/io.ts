import { styleText } from "node:util";

export type Style = "bold" | "red" | "green" | "yellow";

export type Io = {
  writeOut(text: string): void;
  writeErr(text: string): void;
  stdoutIsTTY: boolean;
  stderrIsTTY: boolean;
  columns: number | undefined;
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
};

export function terminalWidth(io: Io): number {
  const envColumns = Number.parseInt(io.env.COLUMNS ?? "", 10);
  return Math.max(40, envColumns || io.columns || 80);
}

export function styled(io: Io, stream: "out" | "err", value: string, style: Style): string {
  const isTty = stream === "out" ? io.stdoutIsTTY : io.stderrIsTTY;
  if (!isTty || io.env.NO_COLOR) return value;
  return styleText(style, value, { validateStream: false });
}
