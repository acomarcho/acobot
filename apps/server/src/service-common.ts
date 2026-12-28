import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const name = 'acobot-stable';
export const home = homedir();
export const root = join(home, '.local/share/acobot');
export const envFile = join(home, '.acobot/env');
export const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
export const run = (program: string, ...args: string[]) =>
  execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

// What a service file says. Reinstalling carries over what the previous one had.
export type Settings = { node: string; main: string; working: string; path: string; port: number; tmpdir?: string };

// What install, restart and the rest need from the system that keeps the service running.
export type Manager = {
  // The service file.
  file: string;
  render(settings: Settings): string;
  saved(): { port?: string; path?: string; working?: string };
  // Whether acobot install wrote this service file.
  managed(text: string): boolean;
  // Whether install may write over it.
  replaceable(text: string): boolean;
  // Runs before an install changes anything.
  prepare(): void;
  // `active` when it runs.
  state(): string;
  // `enabled` when it starts by itself.
  startup(): string;
  pid(): number;
  // Takes in a service file that was just written, and has it start by itself from now on.
  enable(): void | Promise<void>;
  restart(): void;
  stop(): void | Promise<void>;
  // Stops it and keeps it from starting by itself.
  disable(): void | Promise<void>;
  // Takes in a service file that was put back or removed.
  reload(): void;
  logs(): string;
  // Whether this process was started by the running service, from a chat for example.
  inside(): boolean;
  // Runs `acobot install` apart from the service and waits for it.
  installApart(): void | Promise<void>;
};
