import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

// systemd reads ~/.acobot/env itself. launchd cannot, so its service names the file here and the server reads it,
// before anything else. As with systemd, what the file says wins over the service's own settings.
// The name is dropped, so a second copy started from a chat keeps the settings it was given.
const { ACOBOT_ENV_FILE: file } = process.env;
delete process.env.ACOBOT_ENV_FILE;
if (file && existsSync(file)) Object.assign(process.env, parseEnv(readFileSync(file, 'utf8')));
